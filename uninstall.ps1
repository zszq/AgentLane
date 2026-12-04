$ErrorActionPreference = 'Stop'
$registryPath = 'HKCU:\Software\Google\Chrome\NativeMessagingHosts\com.agentlane.codex.v08'
$expected = Join-Path $PSScriptRoot 'native/host-manifest.json'
if (Test-Path -LiteralPath $registryPath) {
    $actual = (Get-Item -LiteralPath $registryPath).GetValue('')
    if ($actual -ne $expected) { throw "注册指向另一安装位置，未更改：$actual" }
    Remove-Item -LiteralPath $registryPath
}
Write-Output '本机连接注册已移除。项目文件、任务记录及 Codex 会话均保留；可在 Chrome 扩展页移除 AgentLane。'
