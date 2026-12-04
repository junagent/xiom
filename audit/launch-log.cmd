@echo off
cd /d C:\Users\16400\xiom\audit
start "" /b C:\Windows\System32\cmd.exe /c ""C:\Users\16400\AppData\Local\Programs\XIOM\XIOM.exe" --remote-debugging-port=9339 > C:\Users\16400\xiom\audit\run.log 2>&1"