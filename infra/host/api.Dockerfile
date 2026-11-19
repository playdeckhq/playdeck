# The persona API. It is never published on its own: the gateway is what agents reach.
# Build from the repository root:  docker build -f infra/host/api.Dockerfile .
FROM python:3.12-slim

ENV PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1

WORKDIR /app

COPY services/api/requirements.txt ./
RUN pip install -r requirements.txt

COPY services/api/ ./

# Not root: nothing in the API needs to write outside its own folder.
RUN useradd --create-home --uid 10001 persona && chown -R persona /app
USER persona

EXPOSE 8000
# One worker. The API keeps conversations in memory, and a second worker would not see them.
CMD ["uvicorn", "main:app", "--host", "0.0.0.0", "--port", "8000", "--workers", "1"]
