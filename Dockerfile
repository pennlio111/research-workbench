# Research Workbench in a container: one image, one port, your data on a volume.
#
#   docker compose up --build        then open http://127.0.0.1:8420
#
# Nothing of whoever built the image is in it: the library, PDFs and API keys
# live in /data, which starts empty. Add your own key in Settings → Providers.

# --- the frontend bundle -----------------------------------------------------
FROM node:20-slim AS ui
WORKDIR /src/frontend
COPY frontend/package.json frontend/package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY frontend/ ./
RUN npm run build

# --- the server --------------------------------------------------------------
FROM python:3.12-slim
WORKDIR /app
ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    RESEARCH_WORKBENCH_HOME=/data
COPY requirements.txt ./
RUN pip install --no-cache-dir -r requirements.txt
COPY backend/ backend/
COPY cli/ cli/
COPY --from=ui /src/frontend/dist frontend/dist
VOLUME /data
EXPOSE 8420
HEALTHCHECK --interval=30s --timeout=3s --start-period=20s \
  CMD python -c "import urllib.request; urllib.request.urlopen('http://127.0.0.1:8420/api/health', timeout=2)"
CMD ["python", "-m", "uvicorn", "backend.main:app", "--host", "0.0.0.0", "--port", "8420"]
