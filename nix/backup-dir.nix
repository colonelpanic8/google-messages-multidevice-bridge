instance:
if instance.backup.directory != null then
  toString instance.backup.directory
else
  "${dirOf instance.database}/backups"
