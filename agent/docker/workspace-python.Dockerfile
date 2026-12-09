# The Python the owner's agent runs its own code with (agent/workspace.mjs): the standard library plus the usual
# tools for documents, data and charts, and a font for Chinese labels. Code runs with no network, so this is all it has.
#   npm run agent:images
#   APT_MIRROR=mirrors.aliyun.com PIP_INDEX_URL=https://mirrors.aliyun.com/pypi/simple npm run agent:images
FROM python:3.12-slim
ARG APT_MIRROR=deb.debian.org
ARG PIP_INDEX_URL=https://pypi.org/simple
RUN sed -i "s|deb.debian.org|${APT_MIRROR}|g" /etc/apt/sources.list.d/debian.sources \
 && apt-get -o Acquire::Retries=3 update \
 && apt-get install -y --no-install-recommends fonts-wqy-microhei \
 && rm -rf /var/lib/apt/lists/*
RUN pip install --no-cache-dir --index-url "$PIP_INDEX_URL" numpy pandas matplotlib pillow openpyxl pypdf python-docx \
 && python -c "import numpy, pandas, matplotlib, PIL, openpyxl, pypdf, docx"
# charts: no display, and Chinese labels drawn with the font above
RUN printf 'backend: Agg\nfont.sans-serif: WenQuanYi Micro Hei, DejaVu Sans\naxes.unicode_minus: False\n' > /etc/matplotlibrc \
 && MATPLOTLIBRC=/etc/matplotlibrc MPLCONFIGDIR=/tmp/mpl python -c "import matplotlib.pyplot as p; p.plot([1, 2]); p.title('中文'); p.savefig('/tmp/t.png')" \
 && rm -rf /tmp/t.png /tmp/mpl
ENV MATPLOTLIBRC=/etc/matplotlibrc PYTHONDONTWRITEBYTECODE=1
USER 65534:65534
WORKDIR /work
