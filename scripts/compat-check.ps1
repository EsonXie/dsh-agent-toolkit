#requires -Version 5.1
<#
.SYNOPSIS
  在隔离临时副本中对指定已构建 dsh 宿主执行两包完整兼容门禁。
.DESCRIPTION
  固定流程：
  1. 校验 HarnessRoot/package.json 并输出宿主 version；检查 Node >=24.9.0 与 pnpm。
  2. 在系统临时目录创建 GUID 命名的仓库副本（排除 .git/、node_modules/、
     deepseek-harness/、.superpowers/、各包 lib/ 与构建缓存）。
  3. 在副本内建立指向 HarnessRoot 的 deepseek-harness Junction，并确认宿主已构建
     （packages/core/agent/package.json 与 lib/index.js 存在）。
  4. 在副本运行 pnpm install，随后依次执行 usage bundle/test/typecheck 与
     toolkit test/typecheck/bundle；每个原生命令检查退出码，失败立即非零退出。
  5. finally 只删除本次 GUID 副本。清理前先单独摘除所有 junction/symlink，
     绝不跟随链接进入 HarnessRoot 或其他目录。

  安全约束：本脚本不修改原工作区与 HarnessRoot，不执行 git commit/push/publish，
  不启动长期 Web 服务。
.EXAMPLE
  powershell -File scripts/compat-check.ps1 -HarnessRoot D:\work\github\dsh\dsh-agent-toolkit\deepseek-harness
.EXAMPLE
  powershell -File scripts/compat-check.ps1 -HarnessRoot C:\Users\Eson\AppData\Local\Temp\opencode\deepseek-harness-0.2.2-rc.1
#>
[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)]
  [string]$HarnessRoot
)

$ErrorActionPreference = 'Stop'

$MinimumNodeVersion = [version]'24.9.0'
$SourceRoot = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..')).Path
$WorkDir = $null
$WorkId = $null
$PnpmExe = $null

$ExcludedTopLevel = @('.git', 'node_modules', 'deepseek-harness', '.superpowers')
$ExcludedDirectoryNames = @(
  'node_modules', '.git', '.turbo', '.vite', '.cache', '.pnpm-store', 'dist', 'coverage'
)

function Assert-ExistingPath {
  param(
    [string]$Path,
    [ValidateSet('Leaf', 'Container')][string]$Kind,
    [string]$Message
  )
  if (-not (Test-Path -LiteralPath $Path -PathType $Kind)) {
    throw "$Message：$Path"
  }
}

function Copy-RepositoryTree {
  param(
    [string]$Source,
    [string]$Destination,
    [string]$RelativePath = ''
  )

  if (-not (Test-Path -LiteralPath $Destination -PathType Container)) {
    New-Item -ItemType Directory -Path $Destination -ErrorAction Stop | Out-Null
  }

  foreach ($item in Get-ChildItem -LiteralPath $Source -Force) {
    $relative = if ($RelativePath -eq '') { $item.Name } else { "$RelativePath/$($item.Name)" }

    if ($ExcludedTopLevel -contains $relative) { continue }
    if ($ExcludedDirectoryNames -contains $item.Name) { continue }
    # 永不跟随 junction/symlink：副本只包含实体文件与目录。
    if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { continue }

    if ($item.PSIsContainer) {
      if ($relative -match '^packages/[^/]+/lib$') { continue }
      Copy-RepositoryTree -Source $item.FullName -Destination (Join-Path $Destination $item.Name) -RelativePath $relative
    } else {
      if ($item.Name -like '*.tsbuildinfo') { continue }
      Copy-Item -LiteralPath $item.FullName -Destination (Join-Path $Destination $item.Name) -Force -ErrorAction Stop
    }
  }
}

# 清理前摘除所有链接（不跟随）。Get-ChildItem 非递归列出子项，遇到 ReparsePoint
# 只删除链接本身（[IO.Directory]::Delete(path, false) 对 Junction/Symlink 不进入目标）。
function Remove-ReparsePoints {
  param([string]$Path)

  foreach ($item in Get-ChildItem -LiteralPath $Path -Force) {
    if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) {
      if ($item.PSIsContainer) {
        [IO.Directory]::Delete($item.FullName, $false)
      } else {
        [IO.File]::Delete($item.FullName)
      }
    } elseif ($item.PSIsContainer) {
      Remove-ReparsePoints -Path $item.FullName
    }
  }
}

# 只允许删除系统临时目录下、本次 GUID 命名的副本；任何其他路径都拒绝。
function Remove-IsolatedCopy {
  param(
    [string]$Path,
    [string]$ExpectedLeaf
  )

  $full = [IO.Path]::GetFullPath($Path)
  $tempRoot = [IO.Path]::GetFullPath([IO.Path]::GetTempPath()).TrimEnd([char[]]@('\', '/'))
  $leaf = Split-Path -Leaf $full
  $parent = [IO.Path]::GetFullPath((Split-Path -Parent $full)).TrimEnd([char[]]@('\', '/'))

  if ($leaf -ne $ExpectedLeaf -or $parent -ne $tempRoot) {
    throw "拒绝清理非本次 GUID 副本：$full"
  }
  if (-not (Test-Path -LiteralPath $full)) { return }

  Remove-ReparsePoints -Path $full
  Remove-Item -LiteralPath $full -Recurse -Force -ErrorAction Stop
}

function Invoke-Gate {
  param(
    [string]$Label,
    [string[]]$Arguments
  )

  Write-Host ''
  Write-Host "=== $Label ===" -ForegroundColor Cyan

  # Windows PowerShell 5.1：EAP=Stop 下原生命令写 stderr 可能误抛终止错误，
  # 故仅在这一段降到 Continue，并立即读取退出码后恢复。
  $previous = $ErrorActionPreference
  $code = 1
  try {
    $ErrorActionPreference = 'Continue'
    & $script:PnpmExe @Arguments
    $code = $LASTEXITCODE
  } finally {
    $ErrorActionPreference = $previous
  }
  if ($code -ne 0) {
    throw "$Label 失败（pnpm 退出码 $code）"
  }
}

$exitCode = 0
try {
  Assert-ExistingPath -Path $HarnessRoot -Kind Container -Message 'HarnessRoot 不存在或不是目录'
  $Harness = (Resolve-Path -LiteralPath $HarnessRoot).Path
  $HarnessPackageJson = Join-Path $Harness 'package.json'
  Assert-ExistingPath -Path $HarnessPackageJson -Kind Leaf -Message 'HarnessRoot 缺少 package.json'

  $HarnessPackage = Get-Content -LiteralPath $HarnessPackageJson -Raw | ConvertFrom-Json
  if ($null -eq $HarnessPackage.version -or [string]::IsNullOrWhiteSpace([string]$HarnessPackage.version)) {
    throw "无法从宿主 package.json 读取 version：$HarnessPackageJson"
  }
  Write-Host "宿主根：$Harness"
  Write-Host "宿主版本：$($HarnessPackage.version)"
  Write-Host "门禁要求：Node >= $MinimumNodeVersion"

  $nodeCommand = Get-Command node -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($null -eq $nodeCommand) {
    throw '未找到 Node.js（node）。本门禁要求 Node >=24.9.0。'
  }
  $nodeVersionText = & $nodeCommand.Source --version
  $nodeExitCode = $LASTEXITCODE
  if ($nodeExitCode -ne 0) {
    throw "node --version 失败（退出码 $nodeExitCode）"
  }
  $nodeVersionText = ([string]($nodeVersionText -join '')).Trim()
  if ($nodeVersionText -notmatch '^v?(\d+\.\d+\.\d+)') {
    throw "无法解析 Node 版本：$nodeVersionText"
  }
  $nodeVersion = [version]$Matches[1]
  if ($nodeVersion -lt $MinimumNodeVersion) {
    throw "Node $nodeVersionText 不满足兼容门禁 Node >=24.9.0。请升级 Node 后重跑；不得降级或用其他 Node/宿主绕过。"
  }
  Write-Host "Node 版本：$nodeVersionText（满足门禁）"

  # 优先原生 pnpm.cmd/.exe：Windows PowerShell 5.1 下 ExternalScript（pnpm.ps1）
  # 不保证回传 $LASTEXITCODE，会把失败误判为成功。
  $pnpmCommand = Get-Command pnpm.cmd -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($null -eq $pnpmCommand) {
    $pnpmCommand = Get-Command pnpm -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
  }
  if ($null -eq $pnpmCommand) {
    throw '未找到 pnpm 可执行文件（pnpm.cmd/.exe）。'
  }
  $PnpmExe = $pnpmCommand.Source
  Write-Host "pnpm：$PnpmExe"

  $tempRoot = [IO.Path]::GetFullPath([IO.Path]::GetTempPath())
  $WorkId = [guid]::NewGuid().ToString('N')
  $WorkDir = Join-Path $tempRoot ('dsh-compat-' + $WorkId)
  if (Test-Path -LiteralPath $WorkDir) {
    throw "临时副本目录已存在：$WorkDir"
  }
  New-Item -ItemType Directory -Path $WorkDir -ErrorAction Stop | Out-Null
  Write-Host "隔离副本：$WorkDir"

  Write-Host '复制当前工作区（排除 .git/、node_modules/、deepseek-harness/、.superpowers/、packages/*/lib 与构建缓存）...'
  Copy-RepositoryTree -Source $SourceRoot -Destination $WorkDir

  $CopyHarness = Join-Path $WorkDir 'deepseek-harness'
  if (Test-Path -LiteralPath $CopyHarness) {
    throw "副本内 deepseek-harness 未被排除：$CopyHarness"
  }
  # PS 5.1：Junction 的目标用 -Value 传入（-Target 是 Value 的别名）。
  New-Item -ItemType Junction -Path $CopyHarness -Value $Harness -ErrorAction Stop | Out-Null

  $junction = Get-Item -LiteralPath $CopyHarness -Force
  if (-not ($junction.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
    throw "未能建立指向 HarnessRoot 的 Junction：$CopyHarness"
  }

  Assert-ExistingPath -Path (Join-Path $CopyHarness 'packages/core/agent/package.json') -Kind Leaf -Message '宿主缺少 packages/core/agent/package.json'
  Assert-ExistingPath -Path (Join-Path $CopyHarness 'packages/core/agent/lib/index.js') -Kind Leaf -Message '宿主未构建（缺少 packages/core/agent/lib/index.js）'
  Write-Host '宿主已构建检查通过。'

  Push-Location -LiteralPath $WorkDir
  try {
    Invoke-Gate -Label 'pnpm install' -Arguments @('install', '--frozen-lockfile')
    Invoke-Gate -Label 'usage bundle' -Arguments @('--dir', 'packages/usage', 'run', 'bundle')
    Invoke-Gate -Label 'usage test' -Arguments @('--dir', 'packages/usage', 'run', 'test')
    Invoke-Gate -Label 'usage typecheck' -Arguments @('--dir', 'packages/usage', 'run', 'typecheck')
    Invoke-Gate -Label 'toolkit test' -Arguments @('--dir', 'packages/toolkit', 'run', 'test')
    Invoke-Gate -Label 'toolkit typecheck' -Arguments @('--dir', 'packages/toolkit', 'run', 'typecheck')
    Invoke-Gate -Label 'toolkit bundle' -Arguments @('--dir', 'packages/toolkit', 'run', 'bundle')
  } finally {
    Pop-Location
  }

  Write-Host ''
  Write-Host "兼容门禁全部通过：宿主 $($HarnessPackage.version)（$Harness）" -ForegroundColor Green
} catch {
  Write-Host ''
  Write-Host "兼容门禁失败：$($_.Exception.Message)" -ForegroundColor Red
  $exitCode = 1
} finally {
  if ($null -ne $WorkDir) {
    try {
      Remove-IsolatedCopy -Path $WorkDir -ExpectedLeaf ('dsh-compat-' + $WorkId)
      Write-Host "已清理隔离副本：$WorkDir"
    } catch {
      # 清理失败不能把已通过/已失败的门禁结果伪装成成功；保留非零退出码。
      $exitCode = 1
      $cleanupError = $_.Exception.Message
      $junctionPath = Join-Path $WorkDir 'deepseek-harness'
      $junctionState = '未发现残留 deepseek-harness Junction'

      # 失败路径仍先尝试摘除最危险的宿主 Junction；即使失败也给出安全的后续指令。
      try {
        if (Test-Path -LiteralPath $junctionPath) {
          $junction = Get-Item -LiteralPath $junctionPath -Force -ErrorAction Stop
          if ($junction.Attributes -band [IO.FileAttributes]::ReparsePoint) {
            [IO.Directory]::Delete($junctionPath, $false)
            $junctionState = '已单独摘除 deepseek-harness Junction'
          } else {
            $junctionState = 'deepseek-harness 不是 ReparsePoint，未自动处理'
          }
        }
      } catch {
        $junctionState = "单独摘除 deepseek-harness Junction 失败：$($_.Exception.Message)"
      }

      Write-Warning "清理隔离副本失败：$WorkDir`n$cleanupError`n$junctionState。请先摘除副本内所有 junction/symlink（只删除链接本身，例如 [IO.Directory]::Delete(`$link, `$false)），至少确保 $junctionPath 与各 node_modules 下的链接已移除，再删除整个副本；不要在 PowerShell 5.1 中直接对含 Junction 的目录执行 Remove-Item -Recurse，否则可能跟随链接进入 HarnessRoot。"
    }
  }
}

exit $exitCode
