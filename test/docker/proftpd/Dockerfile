FROM alpine:3.21
RUN apk add --no-cache proftpd proftpd-mod_tls openssl \
 && openssl req -x509 -nodes -newkey rsa:2048 -days 3650 \
      -subj "/CN=localhost" -addext "subjectAltName=DNS:localhost,IP:127.0.0.1" \
      -keyout /etc/proftpd/key.pem -out /etc/proftpd/cert.pem \
 && chmod 600 /etc/proftpd/key.pem
COPY entrypoint.sh /entrypoint.sh
RUN chmod +x /entrypoint.sh
EXPOSE 21
ENTRYPOINT ["/entrypoint.sh"]
