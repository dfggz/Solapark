@echo off
cd /d "%~dp0"
start "" http://localhost:4790
node server.js
