$ErrorActionPreference = 'Stop'

$entry = Join-Path $PSScriptRoot '..\dist\server\server.js'
if (-not (Test-Path -LiteralPath $entry -PathType Leaf)) {
  throw '请先在项目目录运行 npm run build。'
}

$secure = Read-Host '输入知乎 Access Secret（输入隐藏）' -AsSecureString
$previousSecret = $env:ZHIHU_ACCESS_SECRET
$handle = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
try {
  $env:ZHIHU_ACCESS_SECRET = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($handle).Trim()
} finally {
  [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($handle)
  $secure.Dispose()
}

try {
  if (-not $env:ZHIHU_ACCESS_SECRET) { throw '未输入 Access Secret。' }
  Write-Host '启动本地时效镜服务，按 Ctrl+C 停止。'
  & node $entry
  if ($LASTEXITCODE -ne 0) { throw "时效镜服务退出，代码为 $LASTEXITCODE。" }
} finally {
  $env:ZHIHU_ACCESS_SECRET = $previousSecret
}
