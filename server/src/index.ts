import express from 'express';
import cors from 'cors';
import crypto from 'crypto';
import cron from 'node-cron';
import { rateLimit } from 'express-rate-limit';
import { config } from './config';
import { 
  initDatabase, 
  getApprovedMessages, 
  createMessage, 
  hideExpiredMessages, 
  createUnreviewedMessage, 
  getAuditUsage, 
  getTodayDateString,
  getAllMessagesForAdmin,
  updateMessageById,
  restoreHiddenMessage,
  deleteMessageById
} from './database/db';
import { auditManager } from './services/AuditManager';

const app = express();

// 如果服务部署在 Nginx 反向代理后面，必须启用 trust proxy，否则 rate-limit 会把 Nginx 本地 IP 识别为所有请求的来源
app.set('trust proxy', 1);

// 配置中间件
const allowedOrigins = config.corsOrigins.length > 0
  ? config.corsOrigins
  : ['http://localhost:5173', 'http://127.0.0.1:5173'];

app.use(cors({ origin: allowedOrigins }));
app.use(express.json({ limit: '16kb' }));

// 接口限流中间件：同一个 IP 1 分钟最多请求 30 次 /api 接口，防暴力爬取和恶意刷屏
const apiLimiter = rateLimit({
  windowMs: 1 * 60 * 1000, // 1 分钟
  limit: 30, // 限制 30 次
  message: {
    success: false,
    message: 'Too many requests, please try again later. 请求过于频繁，请稍后再试。'
  },
  standardHeaders: true, // 返回 RateLimit-* 头
  legacyHeaders: false, // 禁用旧的 X-RateLimit-* 头
});

// 发帖专项限流：同一 IP 每分钟最多提交 3 次留言，防止恶意刷屏与审核额度盗刷
const postMessageLimiter = rateLimit({
  windowMs: 1 * 60 * 1000,
  limit: 3,
  message: {
    success: false,
    message: '留言过于频繁，请 1 分钟后再试。'
  },
  standardHeaders: true,
  legacyHeaders: false,
});

// 管理后台防爆破限流：连续认证失败 5 次锁定 15 分钟
const adminAuthLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 5,
  skipSuccessfulRequests: true,
  requestWasSuccessful: (_req, res) => res.statusCode !== 401 && res.statusCode !== 403,
  message: {
    success: false,
    message: '管理员认证失败次数过多，请 15 分钟后再试。'
  },
  standardHeaders: true,
  legacyHeaders: false,
});

// 安全防护中间件：防浏览器直接输入 URL 访问（仅允许携带特定自定义 Header 的 AJAX 请求）
app.use('/api', apiLimiter, (req, res, next) => {
  if (req.headers['x-requested-with'] !== 'XMLHttpRequest') {
    return res.status(403).json({
      success: false,
      message: 'Access Denied: Direct access is not allowed'
    });
  }
  next();
});

function obfuscateId(id: string | number | undefined): number {
  if (id === undefined) return 0;
  const numId = typeof id === 'string' ? parseInt(id, 10) : id;
  // 基于黄金置乱与位混淆算法，将自增 ID 彻底打散，生成看似随机的 8 位纯数字
  let hash = numId ^ 123456789;
  hash = Math.imul(hash, 2654435761 | 0);
  hash = hash ^ (hash >>> 16);
  hash = Math.imul(hash, 2246822519 | 0);
  hash = hash ^ (hash >>> 13);
  return (Math.abs(hash) % 90000000) + 10000000;
}

// 获取所有已通过的留言
app.get('/api/messages', async (req, res) => {
  try {
    const messages = await getApprovedMessages();
    const obfuscatedMessages = messages.map(msg => ({
      ...msg,
      id: obfuscateId(msg.id)
    }));
    res.json({
      success: true,
      data: obfuscatedMessages
    });
  } catch (error: any) {
    console.error('获取留言列表错误:', error);
    res.status(500).json({
      success: false,
      message: '服务器获取留言列表失败'
    });
  }
});

const isValidHexColor = (c: unknown): c is string =>
  typeof c === 'string' && /^#[0-9a-fA-F]{6}$/.test(c);

function isValidAdminToken(token: string, expected: string): boolean {
  const tokenHash = crypto.createHash('sha256').update(token).digest();
  const expectedHash = crypto.createHash('sha256').update(expected).digest();
  return crypto.timingSafeEqual(tokenHash, expectedHash);
}

// 提交新留言
app.post('/api/messages', postMessageLimiter, async (req, res): Promise<any> => {
  try {
    const { content, nickname, color, size } = req.body;

    if (!content || typeof content !== 'string') {
      return res.status(400).json({
        success: false,
        message: '留言内容不能为空'
      });
    }

    const name = (nickname && typeof nickname === 'string' && nickname.trim() !== '') 
      ? nickname.trim() 
      : '匿名';

    // 默认提供一些赛博霓虹色彩以防前端未传或格式非法
    const defaultColors = ['#ff007f', '#00f0ff', '#ffb700', '#ab00ff', '#00ff66'];
    const msgColor = isValidHexColor(color)
      ? color
      : defaultColors[Math.floor(Math.random() * defaultColors.length)];

    const msgSize = (typeof size === 'number' && size >= 1 && size <= 5) ? size : 1;

    // 0. 大模型审核每日配额检查（若超出上限则不进行审核，直接存入 unreviewed_messages 表仅作记录，不公开展示）
    if (config.auditProvider === 'llm') {
      const today = getTodayDateString();
      const currentUsage = await getAuditUsage(today);
      if (currentUsage >= config.llm.dailyLimit) {
        console.warn(`[POST /api/messages] 今日大模型审核调用已达上限 (${currentUsage}/${config.llm.dailyLimit} 次)，当前留言跳过审核，直接记录至 unreviewed_messages 表`);
        await createUnreviewedMessage({
          content,
          nickname: name,
          color: msgColor,
          size: msgSize,
          reason: `超出每日大模型审核上限(${config.llm.dailyLimit}次)，仅记录未审核`
        });

        return res.json({
          success: true,
          message: '留言发布成功！'
        });
      }
    }

    // 1. 进行内容审核 (将内容与昵称联合发送至审核引擎)
    const auditResult = await auditManager.audit(content, name);

    // 2. 无论是否通过都允许存入数据库，但不通过时会写入脱敏后的安全内容，且保留原始文本以供追溯
    if (auditResult.passed) {
      await createMessage({
        content,
        originalContent: content, // 正常留言，展示内容和原始内容一致
        nickname: name,
        color: msgColor,
        size: msgSize,
        status: 'approved'
      });

      return res.json({
        success: true,
        message: '留言发布成功！'
      });
    } else {
      // 审核拦截但选择脱敏入库
      const safeContent = auditResult.filteredContent || auditResult.filteredText || '***(内容违规已屏蔽)';
      const safeNickname = auditResult.filteredNickname || '匿名';

      await createMessage({
        content: safeContent,      // 存入数据库的是屏蔽敏感词后的安全文本，用于 3D 展示
        originalContent: content,  // 妥善保留违规原始文本
        nickname: safeNickname,    // 存入数据库的是已脱敏的安全昵称
        color: msgColor,
        size: msgSize,
        status: 'approved',        // 标记为 approved 允许其在前端球体显示
        rejectReason: auditResult.reason || '敏感内容脱敏'
      });

      return res.json({
        success: true,
        message: '留言发布成功！'
      });
    }
  } catch (error: any) {
    // 捕获并发临界情况下触发的每日上限异常
    if (error.message && error.message.includes('今日大模型调用已达上限')) {
      try {
        const { content, nickname, color, size } = req.body;
        const name = (nickname && typeof nickname === 'string' && nickname.trim() !== '') ? nickname.trim() : '匿名';
        const msgColor = isValidHexColor(color) ? color : '#00f0ff';
        const msgSize = (typeof size === 'number' && size >= 1 && size <= 5) ? size : 1;

        console.warn(`[POST /api/messages] 并发捕获：大模型每日调用已达上限，转存至 unreviewed_messages 表`);
        await createUnreviewedMessage({
          content,
          nickname: name,
          color: msgColor,
          size: msgSize,
          reason: `超出每日大模型审核上限(${config.llm.dailyLimit}次)，仅记录未审核`
        });

        return res.json({
          success: true,
          message: '留言发布成功！'
        });
      } catch (innerErr) {
        console.error('未审核留言记录失败:', innerErr);
      }
    }

    console.error('提交留言错误:', error?.message || '未知错误');
    return res.status(500).json({
      success: false,
      message: '服务器处理留言异常'
    });
  }
});

// 挂载后台防爆破限流中间件
app.use('/api/admin', adminAuthLimiter);

// 管理员权限校验中间件
const adminAuth = (req: express.Request, res: express.Response, next: express.NextFunction): any => {
  if (!config.adminKey) {
    return res.status(503).json({
      success: false,
      message: '管理后台未配置安全密钥，已禁止登录'
    });
  }

  const rawAuth = req.headers['authorization'];
  const bearerToken = typeof rawAuth === 'string' && rawAuth.startsWith('Bearer ')
    ? rawAuth.slice(7).trim()
    : '';
  const headerToken = typeof req.headers['x-admin-token'] === 'string'
    ? req.headers['x-admin-token'].trim()
    : '';
  const token = headerToken || bearerToken;

  if (!token || !isValidAdminToken(token, config.adminKey)) {
    return res.status(401).json({
      success: false,
      message: '管理员口令错误或未提供'
    });
  }
  next();
};

// 验证管理员口令
app.post('/api/admin/verify', adminAuth, (req, res) => {
  res.json({ success: true, message: '认证通过' });
});

// 管理员获取所有留言（包含活跃与已归档）
app.get('/api/admin/messages', adminAuth, async (req, res) => {
  try {
    const messages = await getAllMessagesForAdmin();
    res.json({
      success: true,
      data: messages
    });
  } catch (error: any) {
    console.error('管理员获取留言失败:', error);
    res.status(500).json({ success: false, message: '获取留言列表失败' });
  }
});

// 管理员更新留言
app.put('/api/admin/messages/:id', adminAuth, async (req, res): Promise<any> => {
  try {
    const rawId = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
    const id = parseInt(rawId, 10);
    const { source = 'active', content, nickname, status, rejectReason } = req.body;
    if (isNaN(id)) {
      return res.status(400).json({ success: false, message: 'ID 无效' });
    }
    const ok = await updateMessageById(id, source, { content, nickname, status, rejectReason });
    if (!ok) {
      return res.status(404).json({ success: false, message: '留言未找到或无修改' });
    }
    res.json({ success: true, message: '修改成功' });
  } catch (error: any) {
    console.error('管理员修改留言失败:', error);
    res.status(500).json({ success: false, message: '修改留言失败' });
  }
});

// 管理员将归档留言恢复至主留言列表
app.post('/api/admin/messages/:id/restore', adminAuth, async (req, res): Promise<any> => {
  try {
    const rawId = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
    const id = parseInt(rawId, 10);
    const { content } = req.body;
    if (isNaN(id)) {
      return res.status(400).json({ success: false, message: 'ID 无效' });
    }
    const ok = await restoreHiddenMessage(id, content);
    if (!ok) {
      return res.status(404).json({ success: false, message: '归档留言未找到' });
    }
    res.json({ success: true, message: '已成功恢复至主留言列表' });
  } catch (error: any) {
    console.error('管理员恢复留言失败:', error);
    res.status(500).json({ success: false, message: '恢复留言失败' });
  }
});

// 管理员删除留言
app.delete('/api/admin/messages/:id', adminAuth, async (req, res): Promise<any> => {
  try {
    const rawId = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
    const id = parseInt(rawId, 10);
    const source = (req.query.source === 'hidden') ? 'hidden' : 'active';
    if (isNaN(id)) {
      return res.status(400).json({ success: false, message: 'ID 无效' });
    }
    const ok = await deleteMessageById(id, source);
    if (!ok) {
      return res.status(404).json({ success: false, message: '留言未找到' });
    }
    res.json({ success: true, message: '删除成功' });
  } catch (error: any) {
    console.error('管理员删除留言失败:', error);
    res.status(500).json({ success: false, message: '删除留言失败' });
  }
});

// 启动服务
async function startServer() {
  try {
    // 初始化 SQLite 数据库
    await initDatabase();

    // 每天 0 点将超过 24 小时的含违禁词留言归档到 hidden_messages 表
    cron.schedule('0 0 * * *', async () => {
      const moved = await hideExpiredMessages();
      console.log(`[定时归档] 已将 ${moved} 条过期违禁留言移至 hidden_messages`);
    });

    if (!config.adminKey) {
      console.warn('[安全提示] 未配置 ADMIN_KEY，管理后台登录已自动禁用。');
    }

    app.listen(config.port, config.host, () => {
      console.log(`=========================================`);
      console.log(`  3D Message Board Server is running!    `);
      console.log(`  Local URL: http://${config.host}:${config.port} `);
      console.log(`=========================================`);
    });
  } catch (error) {
    console.error('启动服务器失败:', error);
    process.exit(1);
  }
}

startServer();
