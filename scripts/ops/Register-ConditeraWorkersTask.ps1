# Однократная регистрация системного задания для критических worker Conditera.
# Перед запуском задайте APP_URL и CRON_SECRET в переменных среды Windows текущего пользователя.
$ErrorActionPreference = "Stop"
if ([string]::IsNullOrWhiteSpace($env:APP_URL)) { throw "Сначала задайте пользовательскую переменную APP_URL" }
if ([string]::IsNullOrWhiteSpace($env:CRON_SECRET)) { throw "Сначала задайте пользовательскую переменную CRON_SECRET" }
$workerScript = Join-Path $PSScriptRoot "Invoke-ConditeraWorkers.ps1"
if (-not (Test-Path -LiteralPath $workerScript)) { throw "Не найден worker script: $workerScript" }
$action = New-ScheduledTaskAction -Execute "powershell.exe" -Argument "-NoProfile -NonInteractive -ExecutionPolicy Bypass -File `"$workerScript`""
$trigger = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Minutes 1) -RepetitionDuration (New-TimeSpan -Days 3650)
$settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Minutes 2) -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1)
$principal = New-ScheduledTaskPrincipal -UserId "$env:USERDOMAIN\$env:USERNAME" -LogonType Interactive -RunLevel Limited
Register-ScheduledTask -TaskName "Conditera Critical Workers" -Description "Независимая от n8n обработка доменных событий и доставка уведомлений Conditera" -Action $action -Trigger $trigger -Settings $settings -Principal $principal -Force | Out-Null
Write-Output "Задание Conditera Critical Workers зарегистрировано. Проверьте запуск в Планировщике заданий Windows."
