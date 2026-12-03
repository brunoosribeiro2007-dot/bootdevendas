const fs = require('fs');
const path = require('path');
const winston = require('winston');

const transports = [
  new winston.transports.Console({
    level: 'info',
    format: winston.format.combine(
      winston.format.colorize(),
      winston.format.simple()
    )
  })
];

// Habilita logs em arquivo apenas se o diretório de logs for gravável (compatível com --read-only)
const logsDir = path.resolve(process.cwd(), 'logs');
try {
  fs.mkdirSync(logsDir, { recursive: true });
  fs.accessSync(logsDir, fs.constants.W_OK);
  transports.push(
    new winston.transports.File({ filename: path.join(logsDir, 'error.log'), level: 'error' }),
    new winston.transports.File({ filename: path.join(logsDir, 'combined.log') })
  );
} catch (err) {
  // Sistema de arquivos somente leitura sem volume montado em logs/: segue apenas com stdout/console
}

const logger = winston.createLogger({
  level: 'info',
  format: winston.format.combine(
    winston.format.errors({ stack: true }),
    winston.format.timestamp(),
    winston.format.json()
  ),
  transports
});

module.exports = logger;
