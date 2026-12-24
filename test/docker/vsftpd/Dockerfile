FROM alpine:3.21
RUN apk add --no-cache vsftpd openssl \
 && openssl req -x509 -nodes -newkey rsa:2048 -days 3650 \
      -subj "/CN=localhost" -addext "subjectAltName=DNS:localhost,IP:127.0.0.1" \
      -keyout /etc/vsftpd/key.pem -out /etc/vsftpd/cert.pem
COPY entrypoint.sh /entrypoint.sh
RUN chmod +x /entrypoint.sh
EXPOSE 21
ENTRYPOINT ["/entrypoint.sh"]
