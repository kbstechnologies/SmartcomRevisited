import type { Task } from './automation'

type Template = Pick<Task, 'name' | 'description'> & {
  command: string
  variables?: Array<{ name: string; label: string; value: string }>
}

/** Starting points for common work on Linux servers. Each is copied, then edited. */
export const TASK_TEMPLATES: Template[] = [
  {
    name: 'Disk space report',
    description: 'File systems, and the largest folders in one place',
    command: 'df -hP -x tmpfs -x devtmpfs\ndu -xh --max-depth=1 "$FOLDER" 2>/dev/null | sort -rh | head -n 15',
    variables: [{ name: 'FOLDER', label: 'Folder to look into', value: '/var' }],
  },
  {
    name: 'Updates available',
    description: 'Lists updates without installing them',
    command:
      'if command -v apt-get >/dev/null; then apt-get -s upgrade | grep ^Inst || echo "Up to date"\nelif command -v dnf >/dev/null; then dnf -q check-update || [ $? -eq 100 ]\nelif command -v zypper >/dev/null; then zypper -q list-updates\nelif command -v apk >/dev/null; then apk version -l "<"\nelse echo "No known package manager" >&2; exit 1; fi',
  },
  {
    name: 'Install security updates',
    description: 'Debian and Ubuntu, or Red Hat and its relatives. Needs sudo without a password',
    command:
      'set -e\nif command -v unattended-upgrade >/dev/null; then sudo -n unattended-upgrade -v\nelif command -v dnf >/dev/null; then sudo -n dnf -y upgrade --security\nelse echo "No supported way to install only security updates" >&2; exit 1; fi',
  },
  {
    name: 'Restart a service and check it',
    description: 'Restarts, waits, and fails if it did not stay up',
    command:
      'set -e\nsudo -n systemctl restart -- "$SERVICE"\nsleep 5\nsystemctl is-active -- "$SERVICE"',
    variables: [{ name: 'SERVICE', label: 'Service', value: '' }],
  },
  {
    name: 'Certificate expiry',
    description: 'Fails when a certificate has fewer days left than allowed',
    command:
      'end=$(echo | openssl s_client -servername "$SITE" -connect "$SITE:443" 2>/dev/null | openssl x509 -noout -enddate | cut -d= -f2)\n[ -n "$end" ] || { echo "No certificate from $SITE" >&2; exit 2; }\nleft=$(( ($(date -d "$end" +%s) - $(date +%s)) / 86400 ))\necho "$SITE: $left days left"\n[ "$left" -ge "$DAYS" ]',
    variables: [
      { name: 'SITE', label: 'Site', value: 'example.com' },
      { name: 'DAYS', label: 'Fewest days allowed', value: '21' },
    ],
  },
  {
    name: 'Back up a folder',
    description: 'Makes a dated archive on the server and keeps the newest few',
    command:
      'set -e\nmkdir -p -- "$BACKUPS"\nname=$(basename -- "$FOLDER")\nfile="$BACKUPS/$name-$(date +%Y%m%d-%H%M%S).tar.gz"\ntar -czf "$file" -C "$(dirname -- "$FOLDER")" -- "$name"\nls -lh -- "$file"\nls -1t -- "$BACKUPS/$name-"*.tar.gz | tail -n +$((KEEP + 1)) | while IFS= read -r old; do rm -- "$old"; done',
    variables: [
      { name: 'FOLDER', label: 'Folder', value: '/etc' },
      { name: 'BACKUPS', label: 'Where backups go', value: '/var/backups/smartcom' },
      { name: 'KEEP', label: 'How many to keep', value: '7' },
    ],
  },
  {
    name: 'Failed sign-ins',
    description: 'Addresses with the most rejected SSH sign-ins today',
    command:
      '{ sudo -n journalctl -q -u ssh -u sshd --since today 2>/dev/null || journalctl -q -u ssh -u sshd --since today; } | grep -oE "Failed .* from [0-9a-f.:]+" | awk \'{print $NF}\' | sort | uniq -c | sort -rn | head -n 20',
  },
]
