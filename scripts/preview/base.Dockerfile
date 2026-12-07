FROM busybox:1.37.0

RUN mkdir -p /www/server \
    && printf '%s\n' '<!doctype html>' '<html lang="en">' \
        '<meta charset="utf-8">' '<meta name="robots" content="noindex">' \
        '<title>Directus PR previews</title>' '<h1>Directus PR previews</h1>' \
        '<p>Open a Directus pull request to create a preview.</p>' > /www/index.html \
    && printf '%s\n' '{"status":"ok"}' > /www/server/health

HEALTHCHECK CMD wget -qO /dev/null "http://127.0.0.1:$PORT/"
CMD ["sh", "-ec", "exec httpd -f -p \"$PORT\" -h /www"]
