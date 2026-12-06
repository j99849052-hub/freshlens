param()

$ErrorActionPreference = 'Stop'

$dir = Join-Path $env:USERPROFILE '.freshlens'
$path = Join-Path $dir 'deepseek.key'

$secure = Read-Host '输入 DeepSeek API Key（输入隐藏，不会显示在屏幕上）' -AsSecureString
if ($secure.Length -eq 0) {
  $secure.Dispose()
  throw '未输入 API Key。'
}

$handle = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
try {
  $plain = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($handle)
  New-Item -ItemType Directory -Force -Path $dir | Out-Null
  Set-Content -LiteralPath $path -Value $plain.Trim() -NoNewline -Encoding ascii
  # 仅当前用户可读写
  & icacls.exe $path /inheritance:r /grant:r "$($env:USERNAME):RW" | Out-Null
} finally {
  [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($handle)
  $secure.Dispose()
}

Write-Host "密钥已写入：$path（仅当前用户可读）"
Write-Host '重新启动服务后会自动启用 DeepSeek 语义核验：'
Write-Host '  npm start'
