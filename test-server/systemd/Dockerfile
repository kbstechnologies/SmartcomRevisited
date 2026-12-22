# Disposable server with a real service manager, for exercising services, logs
# and sudo. Not for production use: it allows password login.
# testuser / testpass, who may use sudo with that password.
FROM ubuntu:24.04

RUN apt-get update \
 && apt-get install -y --no-install-recommends \
    systemd dbus openssh-server sudo iproute2 procps curl netcat-openbsd

RUN useradd -m -s /bin/bash -G sudo testuser && echo 'testuser:testpass' | chpasswd

COPY demo.service broken.service /etc/systemd/system/
RUN systemctl enable demo broken ssh

STOPSIGNAL SIGRTMIN+3
# Docker mounts control groups read-only; systemd has to write to its own.
CMD ["/bin/sh", "-c", "mount -o remount,rw /sys/fs/cgroup; exec /lib/systemd/systemd"]
