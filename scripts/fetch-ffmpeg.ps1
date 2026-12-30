# Unduh FFmpeg build Windows (gyan.dev "essentials", mendukung ddagrab) ke resources/bin/ffmpeg.exe
# Pakai: npm run fetch-ffmpeg
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$bin = Join-Path $root 'resources\bin'
$zip = Join-Path $bin 'ffmpeg.zip'
$tmp = Join-Path $bin '_extract'
$url = 'https://www.gyan.dev/ffmpeg/builds/ffmpeg-release-essentials.zip'

New-Item -ItemType Directory -Force -Path $bin | Out-Null
Write-Host "Mengunduh $url ..."
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
$ProgressPreference = 'SilentlyContinue'
Invoke-WebRequest -Uri $url -OutFile $zip -UseBasicParsing

Write-Host 'Mengekstrak...'
if (Test-Path $tmp) { Remove-Item -Recurse -Force $tmp }
Expand-Archive -Path $zip -DestinationPath $tmp -Force
$exe = Get-ChildItem -Path $tmp -Recurse -Filter ffmpeg.exe | Select-Object -First 1
if (-not $exe) { throw 'ffmpeg.exe tidak ditemukan di arsip.' }
Copy-Item $exe.FullName (Join-Path $bin 'ffmpeg.exe') -Force

Remove-Item -Recurse -Force $tmp
Remove-Item -Force $zip
& (Join-Path $bin 'ffmpeg.exe') -hide_banner -version | Select-Object -First 1
$hasDda = (& (Join-Path $bin 'ffmpeg.exe') -hide_banner -filters 2>$null | Select-String 'ddagrab')
if ($hasDda) { Write-Host 'OK: filter ddagrab tersedia.' } else { Write-Warning 'Build ini tidak memiliki ddagrab!' }
