param(
  [Parameter(Mandatory = $true)][string]$Source,
  [Parameter(Mandatory = $true)][string]$Target,
  [Parameter(Mandatory = $true)][string]$Ext,
  [string]$ImageDir = ''
)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
$ext = $Ext.ToLowerInvariant()
$wordExts = @('doc', 'docx')
$app = $null
$doc = $null
$pres = $null
$oldSecurity = $null
$oldUpdateLinks = $null
$oldAlerts = $null
$isWord = $wordExts -contains $ext
$alreadyRunning = $false
try {
  if ($isWord) {
    $alreadyRunning = [bool](Get-Process -Name WINWORD -ErrorAction SilentlyContinue)
    $app = New-Object -ComObject Word.Application
    $oldAlerts = $app.DisplayAlerts
    $app.DisplayAlerts = 0
    $oldSecurity = $app.AutomationSecurity
    $app.AutomationSecurity = 3
    $oldUpdateLinks = $app.Options.UpdateLinksAtOpen
    $app.Options.UpdateLinksAtOpen = $false
    $doc = $app.Documents.Open($Source, $false, $true, $false)
    # 17 = wdFormatPDF
    $doc.SaveAs([ref]$Target, [ref]17)
  } else {
    if ($ext -notin @('ppt', 'pptx')) { throw 'Unsupported presentation format.' }
    $alreadyRunning = [bool](Get-Process -Name POWERPNT -ErrorAction SilentlyContinue)
    $app = New-Object -ComObject PowerPoint.Application
    $oldSecurity = $app.AutomationSecurity
    $app.AutomationSecurity = 3
    $pres = $app.Presentations.Open($Source, $true, $false, $false)
    if ($ImageDir -ne '') {
      # Export every slide as a small JPEG: formulas stay pixel-exact while the
      # stitched PDF stays light enough for pdf.js to render without OOM.
      New-Item -ItemType Directory -Path $ImageDir | Out-Null
      $slideW = $pres.PageSetup.SlideWidth
      $slideH = $pres.PageSetup.SlideHeight
      $scale = 900 / [Math]::Max(1, $slideW)
      $pxW = [int]($slideW * $scale)
      $pxH = [int]($slideH * $scale)
      $index = 1
      foreach ($slide in $pres.Slides) {
        $slide.Export((Join-Path $ImageDir "$index.jpg"), 'JPG', $pxW, $pxH)
        $index++
      }
    } else {
      # 32 = ppSaveAsPDF
      $pres.SaveAs($Target, 32)
    }
  }
  Write-Output 'OK'
  exit 0
} catch {
  Write-Output ('FAIL: ' + $_.Exception.Message)
  exit 1
} finally {
  if ($doc) { try { $doc.Close([ref]$false) } catch { } }
  if ($pres) { try { $pres.Close() } catch { } }
  if ($app) {
    if ($null -ne $oldSecurity) { try { $app.AutomationSecurity = $oldSecurity } catch { } }
    if ($null -ne $oldUpdateLinks) { try { $app.Options.UpdateLinksAtOpen = $oldUpdateLinks } catch { } }
    if ($null -ne $oldAlerts) { try { $app.DisplayAlerts = $oldAlerts } catch { } }
    if (!$alreadyRunning) { try { $app.Quit() } catch { } }
    try { [void][Runtime.InteropServices.Marshal]::ReleaseComObject($app) } catch { }
  }
}
