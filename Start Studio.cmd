@echo off
cd /d "%~dp0"
python studio\app.py
if errorlevel 1 pause
