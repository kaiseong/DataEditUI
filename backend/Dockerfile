FROM python:3.12-slim

ENV PYTHONDONTWRITEBYTECODE=1
ENV PYTHONUNBUFFERED=1

WORKDIR /app

COPY requirements.txt requirements-worker.txt ./
# Exact package versions, so a rebuild installs the same ones.
COPY constraints/api.txt constraints.txt
RUN pip install --no-cache-dir -c constraints.txt -r requirements.txt

COPY datasetui ./datasetui

EXPOSE 7861

CMD ["uvicorn", "datasetui.main:app", "--host", "0.0.0.0", "--port", "7861"]
