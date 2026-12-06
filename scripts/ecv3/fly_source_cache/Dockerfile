FROM python:3.12-slim-trixie

RUN apt-get update && apt-get install -y --no-install-recommends \
    libjxl-tools \
    zstd \
    libexpat1 \
    ca-certificates \
 && rm -rf /var/lib/apt/lists/*

RUN pip install --no-cache-dir \
    numpy \
    pillow \
    rasterio

RUN python3 -c "import rasterio, numpy, PIL, subprocess; subprocess.check_call(['cjxl', '--version']); subprocess.check_call(['zstd', '--version'])"

WORKDIR /app
COPY earth_sources_index.json.gz /app/earth_sources_index.json.gz
COPY earth_land_packs.py /app/earth_land_packs.py
COPY server.py /app/server.py

ENV PYTHONUNBUFFERED=1
EXPOSE 8080

CMD ["python3", "-u", "/app/server.py"]
