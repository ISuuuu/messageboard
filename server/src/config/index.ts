import dotenv from 'dotenv';
import path from 'path';

// 加载环境变量
dotenv.config({ path: path.resolve(__dirname, '../../.env') });

export const config = {
  host: process.env.HOST || '127.0.0.1',
  port: parseInt(process.env.PORT || '3000', 10),
  corsOrigins: (process.env.CORS_ORIGIN || '')
    .split(',')
    .map(s => s.trim())
    .filter(Boolean),
  auditProvider: (process.env.AUDIT_PROVIDER || 'local').toLowerCase(),
  
  baidu: {
    apiKey: process.env.BAIDU_API_KEY || '',
    secretKey: process.env.BAIDU_SECRET_KEY || '',
  },
  
  aliyun: {
    accessKeyId: process.env.ALIYUN_ACCESS_KEY_ID || '',
    accessKeySecret: process.env.ALIYUN_ACCESS_KEY_SECRET || '',
    endpoint: process.env.ALIYUN_ENDPOINT || 'green-international.cn-shanghai.aliyuncs.com',
  },
  
  llm: {
    apiKey: process.env.LLM_API_KEY || '',
    baseUrl: process.env.LLM_BASE_URL || 'https://api.deepseek.com/v1',
    model: process.env.LLM_MODEL || 'deepseek-chat',
    dailyLimit: parseInt(process.env.LLM_DAILY_LIMIT || '1000', 10),
  },

  adminKey: (process.env.ADMIN_KEY || '').trim(),

  dbPath: path.resolve(__dirname, '../../database.db'),
};
