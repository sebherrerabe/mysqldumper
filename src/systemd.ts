export function systemdService(execPath: string, user?: string): string {
  const userLine = user ? `User=${user}\n` : "";
  return `[Unit]
Description=db-backup automated database backup

[Service]
Type=oneshot
${userLine}ExecStart=${execPath} backup
`;
}

export function systemdTimer(time: string): string {
  return `[Unit]
Description=Run db-backup daily

[Timer]
OnCalendar=*-*-* ${time}:00
Persistent=true

[Install]
WantedBy=timers.target
`;
}

export function validateDailyTime(time: string): string {
  if (!/^\d{2}:\d{2}$/.test(time)) {
    throw new Error("Time must use HH:mm format");
  }
  const [hourRaw, minuteRaw] = time.split(":");
  const hour = Number(hourRaw);
  const minute = Number(minuteRaw);
  if (hour > 23 || minute > 59) {
    throw new Error("Time must be a valid 24-hour clock time");
  }
  return time;
}
