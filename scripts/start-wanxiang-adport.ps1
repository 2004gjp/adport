[CmdletBinding()]
param(
    [string]$RepositoryPath = (Join-Path $PSScriptRoot '..'),
    [string]$AdportHome = 'F:\Documents_Archive\taobao\.adport',
    [int]$Port = 17772
)

$ErrorActionPreference = 'Stop'
$resolvedRepository = [System.IO.Path]::GetFullPath($RepositoryPath)
$resolvedHome = [System.IO.Path]::GetFullPath($AdportHome)
$secretPath = Join-Path $resolvedHome 'wanxiang\bridge-secret'
if (-not (Test-Path -LiteralPath $secretPath -PathType Leaf)) {
    throw "未找到 Browser Bridge 共享密钥，请先运行 install-wanxiang-browser-agent.ps1：$secretPath"
}

$env:ADPORT_HOME = $resolvedHome
$env:ADPORT_WANXIANG_BRIDGE = 'true'
$env:ADPORT_WANXIANG_SECRET_PATH = $secretPath
$env:ADPORT_WANXIANG_BRIDGE_PORT = [string]$Port

Write-Host "AdPort 数据目录：$resolvedHome"
Write-Host "Browser Bridge：ws://127.0.0.1:$Port"
Write-Host "启动不会自动执行或重放任何万相台写命令。"
Push-Location -LiteralPath $resolvedRepository
try {
    & pnpm --filter '@adport/provider-wanxiang' build
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
    & pnpm --filter '@adport/mcp' build
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
    & node (Join-Path $resolvedRepository 'packages\mcp\dist\bin.js')
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
} finally {
    Pop-Location
}
