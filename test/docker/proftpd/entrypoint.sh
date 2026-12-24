#!/bin/sh
set -eu
id "$MT_TEST_USER" >/dev/null 2>&1 || adduser -D -h "/home/$MT_TEST_USER" "$MT_TEST_USER"
echo "$MT_TEST_USER:$MT_TEST_PASSWORD" | chpasswd

mkdir -p /run/proftpd

cat > /etc/proftpd/proftpd.conf <<CONF
ServerName "mt-updater test"
ServerType standalone
DefaultServer on
Port 21
UseIPv6 off
UseReverseDNS off
Umask 022
User nobody
Group nobody
MaxInstances 30
DefaultRoot ~
RequireValidShell off
AllowOverwrite on
PassivePorts $PASV_MIN_PORT $PASV_MAX_PORT
MasqueradeAddress 127.0.0.1
WtmpLog off
ScoreboardFile /run/proftpd/proftpd.scoreboard
PidFile /run/proftpd/proftpd.pid
LoadModule mod_tls.c
<IfModule mod_tls.c>
  TLSEngine on
  TLSRequired on
  TLSProtocol TLSv1.2 TLSv1.3
  TLSRSACertificateFile /etc/proftpd/cert.pem
  TLSRSACertificateKeyFile /etc/proftpd/key.pem
  TLSVerifyClient off
</IfModule>
CONF
exec /usr/sbin/proftpd --nodaemon --config /etc/proftpd/proftpd.conf
