# Node.js and the npm packages for the QC Hub's VSWarehouse Token Monitor
FROM node:22-bookworm-slim AS vswarehouse
WORKDIR /vsw
COPY backend/qc_hub/vswarehouse/package.json backend/qc_hub/vswarehouse/package-lock.json ./
RUN npm ci --omit=dev

FROM python:3.12-slim

WORKDIR /app

COPY backend/requirements.txt backend/requirements.txt
RUN pip install --no-cache-dir -r backend/requirements.txt

COPY backend/ backend/
COPY frontend/ frontend/
COPY --from=vswarehouse /usr/local/bin/node /usr/local/bin/node
COPY --from=vswarehouse /vsw/node_modules backend/qc_hub/vswarehouse/node_modules

WORKDIR /app/backend

EXPOSE 8000

CMD ["gunicorn", "backend:app", "-k", "uvicorn.workers.UvicornWorker", "-w", "2", "-b", "0.0.0.0:8000"]
