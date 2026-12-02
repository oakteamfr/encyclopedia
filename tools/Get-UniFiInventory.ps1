<#
.SYNOPSIS
    UniFi (Ubiquiti) inventory: devices, switch ports, uplinks/topology, networks/VLANs, Wi-Fi,
    port profiles, port forwards, firewall rules and routes - for every site of a UniFi Network controller.

.DESCRIPTION
    Read-only: the script only reads the configuration (GET requests). It never changes anything.
    Secrets are removed before saving (Wi-Fi passphrases, RADIUS / VPN keys, every "x_*" field).

    Works with:
      - UniFi OS consoles (UDM, UDM Pro/SE, UDR, UCG, UXG, Cloud Key Gen2+): -Controller https://192.168.1.1
      - Self-hosted UniFi Network Application:                              -Controller https://server:8443

    Output folder:
      - Devices.csv, Ports.csv, Networks.csv, WiFi.csv, PortProfiles.csv, PortForwards.csv, FirewallRules.csv, Routes.csv
      - Encyclopedia-Inventory.csv   (Encyclopedia > Inventory > Import CSV)
      - Encyclopedia-IPPlan.csv      (Encyclopedia > IP Plan > Import CSV)
      - UniFi-Inventory.json         (everything, secrets removed - send this one to build the encyclopedia articles)

.PARAMETER Controller
    Controller URL, e.g. https://192.168.1.1 (UniFi OS) or https://unifi.local:8443 (self-hosted).

.PARAMETER Credential
    A LOCAL UniFi account (not a ui.com cloud / SSO account, no MFA). A "View Only" (read-only) admin is enough.
    If omitted, you are prompted.

.PARAMETER Site
    Site name(s) (the short id, e.g. "default"). Default: all sites the account can see.

.EXAMPLE
    .\Get-UniFiInventory.ps1 -Controller https://192.168.1.1
.EXAMPLE
    .\Get-UniFiInventory.ps1 -Controller https://unifi.client.lan:8443 -Delimiter ","

.NOTES
    Windows PowerShell 5.1 or PowerShell 7. Self-signed controller certificates are accepted.
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)][string]$Controller,
    [System.Management.Automation.PSCredential]$Credential,
    [string[]]$Site,
    [string]$OutputPath = (Join-Path -Path (Get-Location) -ChildPath ("UniFi-Inventory_{0:yyyy-MM-dd_HHmm}" -f (Get-Date))),
    [string]$Delimiter = ';'
)

$ErrorActionPreference = 'Stop'
$Controller = $Controller.TrimEnd('/')
if (-not $Credential) { $Credential = Get-Credential -Message 'Local UniFi account (read-only "View Only" admin is enough)' }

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

# ---------------------------------------------------------------- login
$session = New-Object Microsoft.PowerShell.Commands.WebRequestSession
$headers = @{ 'Content-Type' = 'application/json' }
$body = @{ username = $Credential.UserName; password = $Credential.GetNetworkCredential().Password; remember = $false } | ConvertTo-Json
$apiBase = $null

try {
    # UniFi OS console
    $r = Invoke-WebRequest -Uri "$Controller/api/auth/login" -Method Post -Body $body -Headers $headers -WebSession $session @common
    $csrf = $r.Headers['X-CSRF-Token']; if ($csrf -is [array]) { $csrf = $csrf[0] }
    if ($csrf) { $headers['X-CSRF-Token'] = $csrf }
    $apiBase = "$Controller/proxy/network"
    Write-Host "Connected to a UniFi OS console." -ForegroundColor Green
} catch {
    try {
        # Self-hosted Network Application
        Invoke-WebRequest -Uri "$Controller/api/login" -Method Post -Body $body -Headers $headers -WebSession $session @common | Out-Null
        $apiBase = $Controller
        Write-Host "Connected to a UniFi Network Application." -ForegroundColor Green
    } catch {
        throw "Login failed on $Controller. Use a LOCAL UniFi account without MFA (not a ui.com account). Details: $($_.Exception.Message)"
    }
}

function Get-UniFi {
    param([string]$Path)
    try {
        $r = Invoke-WebRequest -Uri "$apiBase/$Path" -Method Get -Headers $headers -WebSession $session @common
        $json = $r.Content | ConvertFrom-Json
        if ($null -ne $json.data) { return @($json.data) }
        return @($json)
    } catch {
        Write-Verbose "  (not available: $Path - $($_.Exception.Message))"
        return @()
    }
}

# ---------------------------------------------------------------- helpers
$SecretPattern = '^(x_.*|.*passphrase.*|.*password.*|.*secret.*|.*psk.*|.*private_key.*|.*preshared.*|wpa_psk|radius_.*key.*|auth_key|.*_token)$'
function Remove-Secrets {
    # Recursively drops every property that may contain a secret.
    param($Obj)
    if ($null -eq $Obj) { return $null }
    if ($Obj -is [string] -or $Obj -is [ValueType]) { return $Obj }
    if ($Obj -is [System.Collections.IEnumerable]) { return @($Obj | ForEach-Object { Remove-Secrets $_ }) }
    $out = [ordered]@{}
    foreach ($p in $Obj.PSObject.Properties) {
        if ($p.Name -match $SecretPattern) { continue }
        $out[$p.Name] = Remove-Secrets $p.Value
    }
    return [pscustomobject]$out
}

function P { param($Obj, [string]$Name) if ($null -eq $Obj) { return $null }; $p = $Obj.PSObject.Properties[$Name]; if ($p) { return $p.Value }; return $null }

function Format-Uptime {
    param($Seconds)
    if (-not $Seconds) { return '' }
    $t = [TimeSpan]::FromSeconds([double]$Seconds)
    return ('{0}d {1:hh\:mm}' -f $t.Days, $t)
}

function Get-DeviceCategory {
    param([string]$Type)
    switch ($Type) {
        'udm' { 'Firewall' } 'ugw' { 'Firewall' } 'uxg' { 'Firewall' }
        'usw' { 'Switch' } 'uap' { 'Wi-Fi' }
        default { 'Other' }
    }
}

$StateNames = @{ 0 = 'Offline'; 1 = 'Connected'; 2 = 'Pending adoption'; 4 = 'Upgrading'; 5 = 'Provisioning'; 6 = 'Heartbeat missed'; 7 = 'Adopting'; 9 = 'Adoption failed'; 10 = 'Isolated'; 11 = 'Isolated' }

function ConvertTo-NetworkCidr {
    # "192.168.10.1/24" -> @{ Cidr = "192.168.10.0/24"; Gateway = "192.168.10.1" }
    param([string]$IpSubnet)
    if ($IpSubnet -notmatch '^(\d+\.\d+\.\d+\.\d+)/(\d+)$') { return @{ Cidr = $IpSubnet; Gateway = '' } }
    $ip = [Net.IPAddress]::Parse($Matches[1]); $len = [int]$Matches[2]
    $b = $ip.GetAddressBytes(); [Array]::Reverse($b); $n = [BitConverter]::ToUInt32($b, 0)
    $mask = if ($len -eq 0) { [uint32]0 } else { [uint32](([uint64]4294967295 -shl (32 - $len)) -band [uint64]4294967295) }
    $net = [BitConverter]::GetBytes([uint32]($n -band $mask)); [Array]::Reverse($net)
    return @{ Cidr = "$(([Net.IPAddress]$net).ToString())/$len"; Gateway = $Matches[1] }
}

# ---------------------------------------------------------------- collect
New-Item -ItemType Directory -Path $OutputPath -Force | Out-Null
$sites = Get-UniFi 'api/self/sites'
if ($Site) { $sites = @($sites | Where-Object { $Site -contains $_.name -or $Site -contains $_.desc }) }
if (-not $sites) { throw 'No site found (check the account permissions or the -Site value).' }

$raw = [ordered]@{ GeneratedAt = (Get-Date).ToString('o'); Controller = $Controller; Sites = @() }
$devOut = New-Object System.Collections.Generic.List[object]
$portOut = New-Object System.Collections.Generic.List[object]
$netOut = New-Object System.Collections.Generic.List[object]
$wlanOut = New-Object System.Collections.Generic.List[object]
$profOut = New-Object System.Collections.Generic.List[object]
$fwdOut = New-Object System.Collections.Generic.List[object]
$fwOut = New-Object System.Collections.Generic.List[object]
$routeOut = New-Object System.Collections.Generic.List[object]
$encInv = New-Object System.Collections.Generic.List[object]
$encNet = New-Object System.Collections.Generic.List[object]

foreach ($s in $sites) {
    $sid = $s.name; $sname = if ($s.desc) { $s.desc } else { $s.name }
    Write-Host "== Site $sname ($sid)" -ForegroundColor Cyan

    $sysinfo = Get-UniFi "api/s/$sid/stat/sysinfo"
    $health = Get-UniFi "api/s/$sid/stat/health"
    $devices = Get-UniFi "api/s/$sid/stat/device"
    $networks = Get-UniFi "api/s/$sid/rest/networkconf"
    $wlans = Get-UniFi "api/s/$sid/rest/wlanconf"
    $portconf = Get-UniFi "api/s/$sid/rest/portconf"
    $portfwd = Get-UniFi "api/s/$sid/rest/portforward"
    $fwrules = Get-UniFi "api/s/$sid/rest/firewallrule"
    $fwgroups = Get-UniFi "api/s/$sid/rest/firewallgroup"
    $routes = Get-UniFi "api/s/$sid/rest/routing"
    $wlangroups = Get-UniFi "api/s/$sid/rest/wlangroup"
    $clients = Get-UniFi "api/s/$sid/stat/sta"

    $netById = @{}; foreach ($n in $networks) { $netById[$n._id] = $n }
    $profById = @{}; foreach ($p in $portconf) { $profById[$p._id] = $p }
    $devByMac = @{}; foreach ($d in $devices) { $devByMac[$d.mac] = $d }

    # ---- devices
    foreach ($d in $devices) {
        $up = P $d 'uplink'
        $uplinkName = ''
        $uplinkMac = P $up 'uplink_mac'
        if ($uplinkMac -and $devByMac.ContainsKey($uplinkMac)) { $uplinkName = $devByMac[$uplinkMac].name }
        if (-not $uplinkName) { $uplinkName = P $up 'uplink_device_name' }
        $uplinkPort = P $up 'uplink_remote_port'
        $uplinkText = if ($uplinkName) { "$uplinkName$(if ($uplinkPort) { " port $uplinkPort" })" } elseif ((P $up 'type') -eq 'wireless') { 'Wireless mesh' } else { '' }
        $speed = P $up 'speed'
        $state = [int](P $d 'state')
        $ports = @(P $d 'port_table' | Where-Object { $_ })
        $radios = @(P $d 'radio_table_stats' | Where-Object { $_ })
        $cfgNet = P $d 'config_network'

        $row = [pscustomobject]@{
            Site            = $sname
            Name            = if ($d.name) { $d.name } else { $d.mac }
            Category        = Get-DeviceCategory $d.type
            Type            = $d.type
            Model           = $d.model
            ModelName       = P $d 'model_in_lts'
            Serial          = P $d 'serial'
            MAC             = ([string]$d.mac).ToUpper()
            IP              = P $d 'ip'
            IPConfig        = P $cfgNet 'type'
            Firmware        = P $d 'version'
            State           = if ($StateNames.ContainsKey($state)) { $StateNames[$state] } else { "State $state" }
            Adopted         = P $d 'adopted'
            Uptime          = Format-Uptime (P $d 'uptime')
            Uplink          = $uplinkText
            UplinkSpeed     = if ($speed) { "$speed Mbps" } else { '' }
            Ports           = $ports.Count
            PortsUp         = @($ports | Where-Object { $_.up }).Count
            PoEBudgetW      = P $d 'total_max_power'
            Clients         = P $d 'num_sta'
            Channels        = (($radios | ForEach-Object { "$($_.radio) ch$($_.channel)" }) -join ', ')
            Upgradable      = P $d 'upgradable'
            UpgradeTo       = P $d 'upgrade_to_firmware'
            LastSeen        = if (P $d 'last_seen') { ([DateTimeOffset]::FromUnixTimeSeconds([int64](P $d 'last_seen'))).LocalDateTime } else { '' }
        }
        $devOut.Add($row)

        foreach ($p in $ports) {
            $prof = if ($p.portconf_id -and $profById.ContainsKey($p.portconf_id)) { $profById[$p.portconf_id].name } else { '' }
            $native = P $p 'native_networkconf_id'
            if (-not $native -and $p.portconf_id -and $profById.ContainsKey($p.portconf_id)) { $native = P $profById[$p.portconf_id] 'native_networkconf_id' }
            $lldp = @(P $p 'lldp_table' | Where-Object { $_ }) | Select-Object -First 1
            $portOut.Add([pscustomobject]@{
                Site        = $sname
                Device      = $row.Name
                Port        = $p.port_idx
                Name        = $p.name
                Up          = [bool]$p.up
                Speed       = if ($p.up -and $p.speed) { "$($p.speed) Mbps" } else { '' }
                FullDuplex  = P $p 'full_duplex'
                Media       = P $p 'media'
                PoEMode     = P $p 'poe_mode'
                PoEPowerW   = P $p 'poe_power'
                Profile     = $prof
                NativeVLAN  = if ($native -and $netById.ContainsKey($native)) { $netById[$native].name } else { '' }
                IsUplink    = P $p 'is_uplink'
                Neighbor    = if ($lldp) { "$(P $lldp 'chassis_id') $(P $lldp 'port_id')".Trim() } else { '' }
            })
        }

        $encInv.Add([pscustomobject]@{
            'Name' = $row.Name; 'Category' = $row.Category
            'Role' = "$($row.Category) - UniFi $($row.Type)"
            'IP address' = $row.IP; 'VLAN' = ''; 'MAC address' = $row.MAC; 'Location' = $sname
            'Manufacturer' = 'Ubiquiti'; 'Model' = (@($row.ModelName, $row.Model) | Where-Object { $_ } | Select-Object -First 1)
            'Serial number' = $row.Serial; 'OS / Firmware' = "UniFi $($row.Firmware)"
            'Notes' = "Uplink: $($row.Uplink) $($row.UplinkSpeed). Ports: $($row.PortsUp)/$($row.Ports) up. State: $($row.State)."
        })
    }

    # ---- networks / VLANs
    foreach ($n in $networks) {
        $sub = ConvertTo-NetworkCidr (P $n 'ip_subnet')
        $dns = @((P $n 'dhcpd_dns_1'), (P $n 'dhcpd_dns_2'), (P $n 'dhcpd_dns_3'), (P $n 'dhcpd_dns_4')) | Where-Object { $_ }
        $dhcpOn = P $n 'dhcpd_enabled'
        $range = if ($dhcpOn) { "$(P $n 'dhcpd_start') - $(P $n 'dhcpd_stop')" } elseif (P $n 'dhcp_relay_enabled') { 'DHCP relay' } else { '' }
        $vlan = if (P $n 'vlan_enabled') { P $n 'vlan' } elseif ((P $n 'purpose') -in 'corporate', 'guest') { '1 (untagged)' } else { '' }
        $row = [pscustomobject]@{
            Site         = $sname
            Name         = $n.name
            Purpose      = P $n 'purpose'
            VLAN         = $vlan
            Subnet       = $sub.Cidr
            Gateway      = $sub.Gateway
            DHCP         = $range
            DNS          = ($dns -join ', ')
            Domain       = P $n 'domain_name'
            IGMPSnooping = P $n 'igmp_snooping'
            Isolation    = P $n 'network_isolation_enabled'
            InternetAccess = P $n 'internet_access_enabled'
            WANType      = P $n 'wan_type'
            WANIP        = P $n 'wan_ip'
            WANGateway   = P $n 'wan_gateway'
            VPNType      = P $n 'vpn_type'
            Enabled      = P $n 'enabled'
        }
        $netOut.Add($row)
        if ($row.Purpose -in 'corporate', 'guest', 'vlan-only') {
            $encNet.Add([pscustomobject]@{
                'Network name' = $row.Name; 'VLAN ID' = $row.VLAN; 'Subnet (CIDR)' = $row.Subnet; 'Gateway' = $row.Gateway
                'DHCP range' = $row.DHCP; 'DNS servers' = $row.DNS; 'Purpose' = $row.Purpose
                'Notes' = "UniFi site $sname.$(if ($row.Domain) { " Domain: $($row.Domain)." })$(if ($row.Isolation) { ' Network isolation enabled.' })"
            })
        }
    }

    # ---- Wi-Fi (no passphrases)
    foreach ($w in $wlans) {
        $net = P $w 'networkconf_id'
        $wlanOut.Add([pscustomobject]@{
            Site       = $sname
            SSID       = $w.name
            Enabled    = P $w 'enabled'
            Security   = P $w 'security'
            WPAMode    = P $w 'wpa_mode'
            WPA3       = P $w 'wpa3_support'
            Network    = if ($net -and $netById.ContainsKey($net)) { $netById[$net].name } else { '' }
            VLAN       = P $w 'vlan'
            Guest      = P $w 'is_guest'
            Hidden     = P $w 'hide_ssid'
            Bands      = P $w 'wlan_band'
            ClientIsolation = P $w 'l2_isolation'
            Schedule   = P $w 'schedule_enabled'
        })
    }

    foreach ($p in $portconf) {
        $native = P $p 'native_networkconf_id'
        $profOut.Add([pscustomobject]@{
            Site = $sname; Name = $p.name; Forward = P $p 'forward'
            NativeNetwork = if ($native -and $netById.ContainsKey($native)) { $netById[$native].name } else { '' }
            TaggedMgmt = P $p 'tagged_vlan_mgmt'; PoE = P $p 'poe_mode'; Isolation = P $p 'isolation'
        })
    }
    foreach ($f in $portfwd) {
        $fwdOut.Add([pscustomobject]@{
            Site = $sname; Name = $f.name; Enabled = P $f 'enabled'; WAN = P $f 'pfwd_interface'
            Protocol = P $f 'proto'; Source = P $f 'src'; ExternalPort = P $f 'dst_port'
            InternalIP = P $f 'fwd'; InternalPort = P $f 'fwd_port'; Log = P $f 'log'
        })
    }
    foreach ($r in $fwrules) {
        $fwOut.Add([pscustomobject]@{
            Site = $sname; Ruleset = P $r 'ruleset'; Index = P $r 'rule_index'; Name = $r.name; Enabled = P $r 'enabled'
            Action = P $r 'action'; Protocol = P $r 'protocol'
            Source = (@((P $r 'src_address'), (P $r 'src_networkconf_id'), ((P $r 'src_firewallgroup_ids') -join ',')) | Where-Object { $_ }) -join ' '
            Destination = (@((P $r 'dst_address'), (P $r 'dst_port'), ((P $r 'dst_firewallgroup_ids') -join ',')) | Where-Object { $_ }) -join ' '
        })
    }
    foreach ($r in $routes) {
        $routeOut.Add([pscustomobject]@{
            Site = $sname; Name = $r.name; Enabled = P $r 'enabled'; Type = P $r 'static-route_type'
            Network = P $r 'static-route_network'; NextHop = P $r 'static-route_nexthop'; Distance = P $r 'static-route_distance'
        })
    }

    $raw.Sites += [pscustomobject]@{
        Name = $sid; Description = $sname
        SysInfo = Remove-Secrets $sysinfo; Health = Remove-Secrets $health
        Devices = Remove-Secrets $devices; Networks = Remove-Secrets $networks; WLANs = Remove-Secrets $wlans
        WLANGroups = Remove-Secrets $wlangroups; PortProfiles = Remove-Secrets $portconf
        PortForwards = Remove-Secrets $portfwd; FirewallRules = Remove-Secrets $fwrules
        FirewallGroups = Remove-Secrets $fwgroups; Routes = Remove-Secrets $routes
        ClientCount = $clients.Count
        ClientsPerNetwork = @($clients | Group-Object network | ForEach-Object { [pscustomobject]@{ Network = $_.Name; Count = $_.Count } })
    }
    Write-Host "   $($devices.Count) device(s), $($networks.Count) network(s), $($wlans.Count) SSID(s), $($clients.Count) connected client(s)"
}

# ---------------------------------------------------------------- logout
try { Invoke-WebRequest -Uri "$Controller/api/$(if ($apiBase -ne $Controller) { 'auth/' })logout" -Method Post -Headers $headers -WebSession $session @common | Out-Null } catch { }

# ---------------------------------------------------------------- exports
$csv = @{ NoTypeInformation = $true; Delimiter = $Delimiter; Encoding = 'UTF8' }
$devOut | Export-Csv (Join-Path $OutputPath 'Devices.csv') @csv
$portOut | Export-Csv (Join-Path $OutputPath 'Ports.csv') @csv
$netOut | Export-Csv (Join-Path $OutputPath 'Networks.csv') @csv
$wlanOut | Export-Csv (Join-Path $OutputPath 'WiFi.csv') @csv
$profOut | Export-Csv (Join-Path $OutputPath 'PortProfiles.csv') @csv
$fwdOut | Export-Csv (Join-Path $OutputPath 'PortForwards.csv') @csv
$fwOut | Export-Csv (Join-Path $OutputPath 'FirewallRules.csv') @csv
$routeOut | Export-Csv (Join-Path $OutputPath 'Routes.csv') @csv
$encInv | Export-Csv (Join-Path $OutputPath 'Encyclopedia-Inventory.csv') @csv
$encNet | Export-Csv (Join-Path $OutputPath 'Encyclopedia-IPPlan.csv') @csv
$raw | ConvertTo-Json -Depth 12 | Set-Content -Path (Join-Path $OutputPath 'UniFi-Inventory.json') -Encoding UTF8

Write-Host ""
Write-Host "Done: $($devOut.Count) device(s), $($portOut.Count) port(s), $($netOut.Count) network(s), $($wlanOut.Count) SSID(s)." -ForegroundColor Green
Write-Host "Output folder: $OutputPath"
Write-Host "Secrets (Wi-Fi passphrases, VPN/RADIUS keys) were removed from every file." -ForegroundColor DarkGray
$devOut | Sort-Object Category, Name | Format-Table Name, Category, Model, IP, Firmware, State, Uplink -AutoSize
