param([Parameter(Mandatory=$true)][string]$InstallerPath, [Parameter(Mandatory=$true)][string]$EvidencePath)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
$installer = (Resolve-Path -LiteralPath $InstallerPath).Path
$child = Start-Process -FilePath $installer -WindowStyle Hidden -PassThru
$observed = [System.Collections.Generic.List[string]]::new()
$reachedWizard = $false
try {
  $deadline = [DateTime]::UtcNow.AddSeconds(25)
  while ([DateTime]::UtcNow -lt $deadline -and -not $child.HasExited) {
    $condition = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ProcessIdProperty, $child.Id)
    $windows = [System.Windows.Automation.AutomationElement]::RootElement.FindAll([System.Windows.Automation.TreeScope]::Children, $condition)
    foreach ($window in $windows) {
      $elements = $window.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
      $names = @($elements | ForEach-Object { $_.Current.Name } | Where-Object { $_ })
      foreach ($name in $names) { if (-not $observed.Contains($name)) { $observed.Add($name) } }
      # Only acknowledge the language selection dialog; never press Next/Install.
      $hasLanguage = @($names | Where-Object { $_ -match 'installer|language|语言|語言' }).Count -gt 0
      $next = @($elements | Where-Object { $_.Current.ControlType -eq [System.Windows.Automation.ControlType]::Button -and $_.Current.Name -match 'Next|下一步|下一个|下一個' })
      if ($next.Count -gt 0) {
        $reachedWizard = $true
        $cancel = @($elements | Where-Object { $_.Current.ControlType -eq [System.Windows.Automation.ControlType]::Button -and $_.Current.Name -match 'Cancel|取消' })
        if ($cancel.Count -gt 0) { $cancel[0].GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern).Invoke() }
      } elseif ($hasLanguage -and -not $reachedWizard) {
        $ok = @($elements | Where-Object { $_.Current.ControlType -eq [System.Windows.Automation.ControlType]::Button -and $_.Current.Name -match '^OK$|^确定$|^確定$' })
        if ($ok.Count -gt 0) { $ok[0].GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern).Invoke() }
      } elseif ($reachedWizard) {
        $confirm = @($elements | Where-Object { $_.Current.ControlType -eq [System.Windows.Automation.ControlType]::Button -and $_.Current.Name -match '^Yes$|是|是的' })
        if ($confirm.Count -gt 0) { $confirm[0].GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern).Invoke() }
      }
    }
    Start-Sleep -Milliseconds 200
    $child.Refresh()
  }
  if (-not $reachedWizard) { throw 'Installation wizard was not observed; no installation was attempted.' }
  $child.Refresh()
  $result = @{wizardObserved=$reachedWizard;installClicked=$false;installerExited=$child.HasExited;observedLabels=$observed;checkedAt=[DateTimeOffset]::Now.ToString('o')}
  if ($child.HasExited) { $result.exitCode=$child.ExitCode }
  $result | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath $EvidencePath -Encoding utf8
  $result | Select-Object wizardObserved,installClicked,installerExited,exitCode
} finally {
  # Only our exact installer process, never MultiZen or another installer's PID.
  $child.Refresh()
  if (-not $child.HasExited) { $child.Kill(); $child.WaitForExit(5000) | Out-Null }
}
