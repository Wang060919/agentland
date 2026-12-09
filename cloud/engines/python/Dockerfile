# The environment model packages run in on a Linux host (cloud/engines/python.mjs, runtime docker):
#   npm run cloud:images
# The same libraries as the macOS environment (requirements.txt), torch from the CPU-only index (a GPU host builds
# its own variant). The cloud mounts the package read-only at /model and its harness at /host/host.py, and runs the
# container with --network none, a read-only root and a non-root user.
FROM python:3.12-slim
COPY requirements.txt /tmp/requirements.txt
# rtmlib pulls in the desktop builds of OpenCV (opencv-python, opencv-contrib-python), which need X11 libraries a
# server does not have: keep only the headless one
RUN pip install --no-cache-dir --extra-index-url https://download.pytorch.org/whl/cpu -r /tmp/requirements.txt \
 && pip uninstall -y opencv-python opencv-contrib-python \
 && pip install --no-cache-dir --force-reinstall --no-deps "$(grep -i '^opencv-python-headless' /tmp/requirements.txt)" \
 && rm /tmp/requirements.txt
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1
USER 65534:65534
WORKDIR /tmp
