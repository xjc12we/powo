# Nova Online + OTP service — Back4App Containers
FROM node:20-slim

# 安装 Python（给 main.py 的验证码服务用）+ 证书
RUN apt-get update && apt-get install -y --no-install-recommends python3 python3-pip ca-certificates \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# Node 依赖
COPY package.json package-lock.json ./
RUN npm ci --omit=dev

# Python 依赖
COPY requirements.txt ./
RUN pip3 install --no-cache-dir --break-system-packages -r requirements.txt

# 业务代码
COPY server.js main.py ./
COPY public ./public

ENV NODE_ENV=production
ENV PORT=3000
ENV OTP_URL=http://127.0.0.1:10000
ENV PYTHONUNBUFFERED=1

EXPOSE 3000
EXPOSE 10000

# 同时启动：OTP 服务（127.0.0.1:10000）+ Nova 主站（$PORT）
CMD ["sh", "-c", "PORT=10000 python3 main.py & exec node server.js"]
