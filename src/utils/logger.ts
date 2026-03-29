import winston from "winston";

const { combine, timestamp, printf, colorize } = winston.format;

const botFormat = printf(({ level, message, timestamp, module }) => {
  const mod = module ? `[${module}]` : "";
  return `${timestamp} ${level} ${mod} ${message}`;
});

export const logger = winston.createLogger({
  level: process.env.LOG_LEVEL || "info",
  format: combine(timestamp({ format: "HH:mm:ss.SSS" }), botFormat),
  transports: [
    new winston.transports.Console({
      format: combine(colorize(), timestamp({ format: "HH:mm:ss.SSS" }), botFormat),
    }),
    new winston.transports.File({
      filename: "bot.log",
      maxsize: 10 * 1024 * 1024, // 10MB
      maxFiles: 5,
    }),
  ],
});

export function createModuleLogger(moduleName: string) {
  return logger.child({ module: moduleName });
}
