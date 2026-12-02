<#
.SYNOPSIS
    GLPI inventory export: computers (OS, CPU, RAM, disks, network, warranty, antivirus), monitors, printers,
    network equipment, phones and peripherals, through the GLPI REST API (apirest.php).

.DESCRIPTION
    Read-only: the script only reads data (GET requests) and closes its API session at the end.
    Windows product keys / license numbers are never exported.

    Output folder:
      - Computers.csv, Monitors.csv, Printers.csv, NetworkEquipment.csv, Phones.csv, Peripherals.csv
      - Software.csv                 (only with -IncludeSoftware)
      - Summary.csv                  (counts per type / state / location)
      - Encyclopedia-Inventory.csv   (Encyclopedia > Inventory > Import CSV)
      - GLPI-Inventory.json          (everything - send this one to build the encyclopedia articles)

    Prerequisites in GLPI (administrator):
      1. Setup > General > API: enable the REST API and "Enable login with external token".
      2. Optionally add an API client (App-Token) restricted to your IP address.
      3. With a user having read access to the assets (a read-only profile is enough):
         My settings > Remote access keys > API token > Regenerate, then copy the token.

.PARAMETER GlpiUrl
    GLPI base URL, e.g. https://172.16.1.19 or https://172.16.1.19/glpi (the script adds /apirest.php).

.PARAMETER UserToken
    The API token of the user (My settings > Remote access keys).

.PARAMETER AppToken
    The App-Token of the API client, if one is required by GLPI.

.PARAMETER IncludeSoftware
    Also export the installed software of each computer (slower).

.EXAMPLE
    .\Get-GLPIInventory.ps1 -GlpiUrl https://172.16.1.19 -UserToken xxxxxxxx
.EXAMPLE
    .\Get-GLPIInventory.ps1 -GlpiUrl https://glpi.transcure.local -UserToken xxxx -AppToken yyyy -IncludeSoftware

.NOTES
    Tested API: GLPI 9.5 / 10.x legacy REST API (apirest.php). Windows PowerShell 5.1 or PowerShell 7.
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)][string]$GlpiUrl,
    [Parameter(Mandatory = $true)][string]$UserToken,
    [string]$AppToken,
    [switch]$IncludeSoftware,
    [string]$OutputPath = (Join-Path -Path (Get-Location) -ChildPath ("GLPI-Inventory_{0:yyyy-MM-dd_HHmm}" -f (Get-Date))),
    [string]$Delimiter = ';'
)

$ErrorActionPreference = 'Stop'
$Base = $GlpiUrl.TrimEnd('/')
if ($Base -notmatch 'apirest\.php$') { $Base = "$Base/apirest.php" }

# ---------------------------------------------------------------- TLS / self-signed certificates
$isPS7 = $PSVersionTable.PSVersion.Major -ge 7
if (-not $isPS7) {
    [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
    if (-not ('TrustAllCertsPolicy' -as [type])) {
        Add-Type @"
using System.Net; using System.Security.Cryptography.X509Certificates;
public class TrustAllCertsPolicy : ICertificatePolicy {
  public bool CheckValidationResult(ServicePoint sp, X509Certificate cert, WebRequest req, int problem) { return true; }
}
"@
    }
    [Net.ServicePointManager]::CertificatePolicy = New-Object TrustAllCertsPolicy
}
$common = @{ UseBasicParsing = $true }
if ($isPS7) { $common.SkipCertificateCheck = $true }

# ---------------------------------------------------------------- session
$headers = @{ 'Content-Type' = 'application/json'; 'Authorization' = "user_token $UserToken" }
if ($AppToken) { $headers['App-Token'] = $AppToken }
try {
    $r = Invoke-WebRequest -Uri "$Base/initSession" -Method Get -Headers $headers @common
    $sessionToken = ($r.Content | ConvertFrom-Json).session_token
} catch {
    throw "Cannot open a GLPI API session on $Base. Check that the REST API and 'login with external token' are enabled, the user token, and the App-Token if required. Details: $($_.Exception.Message)"
}
$headers.Remove('Authorization')
$headers['Session-Token'] = $sessionToken
Write-Host "Connected to GLPI ($Base)." -ForegroundColor Green

function Get-Glpi {
    param([string]$Path)
    try {
        $r = Invoke-WebRequest -Uri "$Base/$Path" -Method Get -Headers $headers @common
        if (-not $r.Content) { return @() }
        return ($r.Content | ConvertFrom-Json)
    } catch {
        Write-Verbose "  (not available: $Path - $($_.Exception.Message))"
        return $null
    }
}

function Get-GlpiAll {
    # All items of a type, page by page (100 per request).
    param([string]$ItemType)
    $all = @(); $start = 0; $page = 100
    while ($true) {
        $end = $start + $page - 1
        $items = Get-Glpi "$ItemType/?expand_dropdowns=true&range=$start-$end"
        if ($null -eq $items) { break }
        $items = @($items)
        $all += $items
        if ($items.Count -lt $page) { break }
        $start += $page
    }
    return $all
}

function P { param($Obj, [string]$Name) if ($null -eq $Obj) { return $null }; $p = $Obj.PSObject.Properties[$Name]; if ($p) { return $p.Value }; return $null }

function Clean {
    # GLPI returns "0" or "&nbsp;" for empty dropdowns.
    param($Value)
    if ($null -eq $Value) { return '' }
    $v = [string]$Value
    if ($v -eq '0' -or $v -eq '&nbsp;' -or $v -eq 'N/A') { return '' }
    return [System.Net.WebUtility]::HtmlDecode($v).Trim()
}

function Get-PortInfo {
    # Extracts MAC and IP addresses from the "_networkports" structure of an item.
    param($Item)
    $macs = New-Object System.Collections.Generic.List[string]
    $ips = New-Object System.Collections.Generic.List[string]
    $np = P $Item '_networkports'
    if ($np) {
        foreach ($type in $np.PSObject.Properties) {
            foreach ($port in @($type.Value)) {
                $mac = Clean (P $port 'mac')
                if ($mac -and $mac -ne '00:00:00:00:00:00' -and -not $macs.Contains($mac)) { $macs.Add($mac) }
                $nn = P $port 'NetworkName'
                foreach ($ip in @(P $nn 'IPAddress')) {
                    $addr = Clean (P $ip 'name')
                    if ($addr -match '^\d+\.\d+\.\d+\.\d+$' -and $addr -notmatch '^(127\.|169\.254\.)' -and -not $ips.Contains($addr)) { $ips.Add($addr) }
                }
            }
        }
    }
    return @{ MAC = ($macs -join ', '); IP = ($ips -join ', ') }
}

function Get-Infocom {
    param([string]$ItemType, $Id)
    $ic = @(Get-Glpi "$ItemType/$Id/Infocom?expand_dropdowns=true") | Select-Object -First 1
    if (-not $ic) { return @{ BuyDate = ''; WarrantyEnd = ''; Supplier = ''; Order = '' } }
    $wEnd = ''
    $wStart = Clean (P $ic 'warranty_date')
    $wDur = [int](P $ic 'warranty_duration')
    if ($wStart -and $wDur -gt 0) { try { $wEnd = ([datetime]$wStart).AddMonths($wDur).ToString('yyyy-MM-dd') } catch { } }
    return @{ BuyDate = Clean (P $ic 'buy_date'); WarrantyEnd = $wEnd; Supplier = Clean (P $ic 'suppliers_id'); Order = Clean (P $ic 'order_number') }
}

# ---------------------------------------------------------------- collect
New-Item -ItemType Directory -Path $OutputPath -Force | Out-Null
$raw = [ordered]@{ GeneratedAt = (Get-Date).ToString('o'); Source = $GlpiUrl }
$glpiConfig = Get-Glpi 'getGlpiConfig'
if ($glpiConfig) { $raw.GlpiVersion = P (P $glpiConfig 'cfg_glpi') 'version' }

$encInv = New-Object System.Collections.Generic.List[object]
$softOut = New-Object System.Collections.Generic.List[object]

# ---- computers
Write-Host "Reading computers..." -ForegroundColor Cyan
$computers = @(Get-GlpiAll 'Computer')
$compOut = New-Object System.Collections.Generic.List[object]
$i = 0
foreach ($c in $computers) {
    $i++
    Write-Progress -Activity 'Computers' -Status "$i / $($computers.Count) - $($c.name)" -PercentComplete (100 * $i / [math]::Max(1, $computers.Count))
    $id = $c.id
    $detail = Get-Glpi "Computer/$($id)?expand_dropdowns=true&with_networkports=true"
    $ports = Get-PortInfo $detail

    $os = @(Get-Glpi "Computer/$id/Item_OperatingSystem?expand_dropdowns=true") | Select-Object -First 1
    $osText = (@((Clean (P $os 'operatingsystems_id')), (Clean (P $os 'operatingsystemeditions_id')), (Clean (P $os 'operatingsystemversions_id')), (Clean (P $os 'operatingsystemarchitectures_id'))) | Where-Object { $_ }) -join ' '

    $cpus = @(Get-Glpi "Computer/$id/Item_DeviceProcessor?expand_dropdowns=true" | Where-Object { $_ })
    $cpuText = (($cpus | ForEach-Object { Clean (P $_ 'deviceprocessors_id') } | Select-Object -Unique) -join ', ')
    $cores = ($cpus | ForEach-Object { [int](P $_ 'nbcores') } | Measure-Object -Sum).Sum

    $mems = @(Get-Glpi "Computer/$id/Item_DeviceMemory?expand_dropdowns=true" | Where-Object { $_ })
    $ramMB = ($mems | ForEach-Object { [double](P $_ 'size') } | Measure-Object -Sum).Sum

    $hdds = @(Get-Glpi "Computer/$id/Item_DeviceHardDrive?expand_dropdowns=true" | Where-Object { $_ })
    $hddText = (($hdds | ForEach-Object { "$(Clean (P $_ 'deviceharddrives_id')) ($([math]::Round([double](P $_ 'capacity') / 1024)) GB)" }) -join ' | ')

    $vols = @(Get-Glpi "Computer/$id/Item_Disk" | Where-Object { $_ })
    $volText = (($vols | ForEach-Object {
        $t = [double](P $_ 'totalsize'); $f = [double](P $_ 'freesize')
        "$(Clean (P $_ 'mountpoint')) $([math]::Round($t / 1024)) GB ($([math]::Round($f / 1024)) GB free)"
    }) -join ' | ')

    $av = $null
    foreach ($avType in 'ItemAntivirus', 'ComputerAntivirus') {
        $tmp = @(Get-Glpi "Computer/$id/$($avType)?expand_dropdowns=true" | Where-Object { $_ })
        if ($tmp.Count) { $av = $tmp; break }
    }
    $avText = (($av | ForEach-Object { "$(Clean (P $_ 'name')) $(Clean (P $_ 'antivirus_version'))$(if ((P $_ 'is_active') -eq 1) { '' } else { ' (inactive)' })$(if ((P $_ 'is_uptodate') -eq 0) { ' (not up to date)' })".Trim() }) -join ' | ')

    $ic = Get-Infocom 'Computer' $id

    $row = [pscustomobject]@{
        Id              = $id
        Name            = Clean $c.name
        Type            = Clean (P $c 'computertypes_id')
        Manufacturer    = Clean (P $c 'manufacturers_id')
        Model           = Clean (P $c 'computermodels_id')
        Serial          = Clean (P $c 'serial')
        InventoryNumber = Clean (P $c 'otherserial')
        State           = Clean (P $c 'states_id')
        Location        = Clean (P $c 'locations_id')
        User            = Clean (P $c 'users_id')
        Contact         = Clean (P $c 'contact')
        Group           = Clean (P $c 'groups_id')
        TechUser        = Clean (P $c 'users_id_tech')
        OS              = $osText
        OSInstallDate   = Clean (P $os 'install_date')
        CPU             = $cpuText
        Cores           = $cores
        RAM_GB          = if ($ramMB) { [math]::Round($ramMB / 1024, 1) } else { '' }
        Disks           = $hddText
        Volumes         = $volText
        IP              = $ports.IP
        MAC             = $ports.MAC
        Antivirus       = $avText
        BuyDate         = $ic.BuyDate
        WarrantyEnd     = $ic.WarrantyEnd
        Supplier        = $ic.Supplier
        LastInventory   = Clean (@((P $c 'last_inventory_update'), (P $c 'date_mod')) | Where-Object { $_ } | Select-Object -First 1)
        UUID            = Clean (P $c 'uuid')
        Comment         = Clean (P $c 'comment')
    }
    $compOut.Add($row)

    $cat = if ("$($row.Type) $($row.Model)" -match 'portable|laptop|notebook|book|latitude|thinkpad|elitebook|probook|surface') { 'Laptop' } elseif ($row.Type -match 'serv') { 'Server' } else { 'Workstation' }
    $encInv.Add([pscustomobject]@{
        'Name' = $row.Name; 'Category' = $cat; 'Role' = (@($row.User, $row.Contact) | Where-Object { $_ } | Select-Object -First 1)
        'IP address' = ($row.IP -split ', ')[0]; 'VLAN' = ''; 'MAC address' = ($row.MAC -split ', ')[0]; 'Location' = $row.Location
        'Manufacturer' = $row.Manufacturer; 'Model' = $row.Model; 'Serial number' = $row.Serial; 'OS / Firmware' = $row.OS
        'Warranty / support until' = $row.WarrantyEnd
        'Notes' = "GLPI #$id. State: $($row.State). CPU: $($row.CPU). RAM: $($row.RAM_GB) GB. Antivirus: $($row.Antivirus)."
    })

    if ($IncludeSoftware) {
        foreach ($s in @(Get-Glpi "Computer/$id/Item_SoftwareVersion?expand_dropdowns=true&range=0-999" | Where-Object { $_ })) {
            $softOut.Add([pscustomobject]@{ Computer = $row.Name; Software = Clean (P $s 'softwares_id'); Version = Clean (P $s 'softwareversions_id'); InstallDate = Clean (P $s 'date_install') })
        }
    }
}
Write-Progress -Activity 'Computers' -Completed

# ---- other asset types
$otherTypes = [ordered]@{
    Monitor          = @{ Model = 'monitormodels_id'; Type = 'monitortypes_id'; Category = 'Monitor'; File = 'Monitors.csv' }
    Printer          = @{ Model = 'printermodels_id'; Type = 'printertypes_id'; Category = 'Printer'; File = 'Printers.csv' }
    NetworkEquipment = @{ Model = 'networkequipmentmodels_id'; Type = 'networkequipmenttypes_id'; Category = 'Switch'; File = 'NetworkEquipment.csv' }
    Phone            = @{ Model = 'phonemodels_id'; Type = 'phonetypes_id'; Category = 'Phone'; File = 'Phones.csv' }
    Peripheral       = @{ Model = 'peripheralmodels_id'; Type = 'peripheraltypes_id'; Category = 'Other'; File = 'Peripherals.csv' }
}
$others = [ordered]@{}
foreach ($t in $otherTypes.Keys) {
    Write-Host "Reading $t..." -ForegroundColor Cyan
    $cfg = $otherTypes[$t]
    $list = New-Object System.Collections.Generic.List[object]
    foreach ($it in @(Get-GlpiAll $t)) {
        $ports = @{ IP = ''; MAC = '' }
        if ($t -in 'Printer', 'NetworkEquipment', 'Phone') { $ports = Get-PortInfo (Get-Glpi "$t/$($it.id)?expand_dropdowns=true&with_networkports=true") }
        $ic = Get-Infocom $t $it.id
        $row = [pscustomobject]@{
            Id = $it.id; Name = Clean $it.name; Type = Clean (P $it $cfg.Type); Manufacturer = Clean (P $it 'manufacturers_id')
            Model = Clean (P $it $cfg.Model); Serial = Clean (P $it 'serial'); InventoryNumber = Clean (P $it 'otherserial')
            State = Clean (P $it 'states_id'); Location = Clean (P $it 'locations_id'); User = Clean (P $it 'users_id')
            Contact = Clean (P $it 'contact'); IP = $ports.IP; MAC = $ports.MAC; Firmware = ''
            BuyDate = $ic.BuyDate; WarrantyEnd = $ic.WarrantyEnd; Supplier = $ic.Supplier
            Comment = Clean (P $it 'comment')
        }
        $list.Add($row)
        $encInv.Add([pscustomobject]@{
            'Name' = $row.Name; 'Category' = $cfg.Category; 'Role' = (@($row.Type, $row.User) | Where-Object { $_ }) -join ' - '
            'IP address' = ($row.IP -split ', ')[0]; 'VLAN' = ''; 'MAC address' = ($row.MAC -split ', ')[0]; 'Location' = $row.Location
            'Manufacturer' = $row.Manufacturer; 'Model' = $row.Model; 'Serial number' = $row.Serial; 'OS / Firmware' = ''
            'Warranty / support until' = $row.WarrantyEnd
            'Notes' = "GLPI $t #$($row.Id). State: $($row.State)."
        })
    }
    $others[$t] = $list
    Write-Host "   $($list.Count) item(s)"
}

# ---- reference lists (to understand states and locations)
$raw.States = @(Get-GlpiAll 'State' | ForEach-Object { [pscustomobject]@{ Name = Clean $_.completename; Comment = Clean $_.comment } })
$raw.Locations = @(Get-GlpiAll 'Location' | ForEach-Object { [pscustomobject]@{ Name = Clean $_.completename; Building = Clean (P $_ 'building'); Room = Clean (P $_ 'room') } })

# ---------------------------------------------------------------- close session
try { Invoke-WebRequest -Uri "$Base/killSession" -Method Get -Headers $headers @common | Out-Null } catch { }

# ---------------------------------------------------------------- exports
$csv = @{ NoTypeInformation = $true; Delimiter = $Delimiter; Encoding = 'UTF8' }
$compOut | Export-Csv (Join-Path $OutputPath 'Computers.csv') @csv
foreach ($t in $otherTypes.Keys) { $others[$t] | Export-Csv (Join-Path $OutputPath $otherTypes[$t].File) @csv }
if ($IncludeSoftware) { $softOut | Export-Csv (Join-Path $OutputPath 'Software.csv') @csv }
$encInv | Select-Object 'Name', 'Category', 'Role', 'IP address', 'VLAN', 'MAC address', 'Location', 'Manufacturer', 'Model', 'Serial number', 'OS / Firmware', 'Warranty / support until', 'Notes' |
    Export-Csv (Join-Path $OutputPath 'Encyclopedia-Inventory.csv') @csv

$summary = New-Object System.Collections.Generic.List[object]
$allRows = @($compOut | ForEach-Object { $_ | Add-Member -NotePropertyName ItemType -NotePropertyValue 'Computer' -PassThru })
foreach ($t in $otherTypes.Keys) { $allRows += @($others[$t] | ForEach-Object { $_ | Add-Member -NotePropertyName ItemType -NotePropertyValue $t -PassThru }) }
$allRows | Group-Object ItemType, State, Location | ForEach-Object {
    $p = $_.Group[0]
    $summary.Add([pscustomobject]@{ ItemType = $p.ItemType; State = $p.State; Location = $p.Location; Count = $_.Count })
}
$summary | Sort-Object ItemType, State, Location | Export-Csv (Join-Path $OutputPath 'Summary.csv') @csv

$raw.Computers = $compOut
foreach ($t in $otherTypes.Keys) { $raw[$t] = $others[$t] }
if ($IncludeSoftware) {
    $raw.SoftwareSummary = @($softOut | Group-Object Software | Sort-Object Count -Descending | ForEach-Object {
        [pscustomobject]@{ Software = $_.Name; Installations = $_.Count; Versions = (($_.Group | Select-Object -ExpandProperty Version -Unique) -join ', ') } })
}
$raw | ConvertTo-Json -Depth 6 | Set-Content -Path (Join-Path $OutputPath 'GLPI-Inventory.json') -Encoding UTF8

Write-Host ""
Write-Host "Done: $($compOut.Count) computer(s), $(($others.Values | ForEach-Object { $_.Count } | Measure-Object -Sum).Sum) other asset(s)." -ForegroundColor Green
Write-Host "Output folder: $OutputPath"
$summary | Group-Object ItemType | ForEach-Object { "{0,-18} {1,5}" -f $_.Name, (($_.Group | Measure-Object Count -Sum).Sum) }
