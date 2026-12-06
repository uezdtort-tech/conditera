# Запускается Планировщиком заданий Windows каждую минуту.
# APP_URL и CRON_SECRET должны быть заданы в защищённом окружении службы/задачи.
$ErrorActionPreference = "Stop"

if ([string]::IsNullOrWhiteSpace($env:APP_URL)) { throw "APP_URL is not configured" }
if ([string]::IsNullOrWhiteSpace($env:CRON_SECRET)) { throw "CRON_SECRET is not configured" }

$base = $env:APP_URL.TrimEnd("/")
$headers = @{ "X-Cron-Secret" = $env:CRON_SECRET; "Content-Type" = "application/json" }
$workers = @(
  @{ Name = "domain-events"; Path = "/api/cron/domain-events" },
  @{ Name = "notifications"; Path = "/api/cron/notifications" }
)

foreach ($worker in $workers) {
  try {
    $result = Invoke-RestMethod -Method Post -Uri "$base$($worker.Path)" -Headers $headers -Body '{"limit":50}' -TimeoutSec 55
    Write-Output ("[{0}] success claimed={1} processed={2} delivered={3} retryScheduled={4}" -f $worker.Name, $result.claimed, $result.processed, $result.delivered, $result.retryScheduled)
  } catch {
    # Не выводить заголовки запроса или значения переменных окружения: CRON_SECRET — секрет.
    Write-Warning ("[{0}] worker request failed: {1}" -f $worker.Name, $_.Exception.Message)
  }
}
