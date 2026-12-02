<#
.SYNOPSIS
    Hyper-V inventory: hosts, virtual switches, VMs, vCPU, memory, disks, network adapters, VLANs,
    checkpoints, replication, integration services and guest OS.

.DESCRIPTION
    Read-only script (it changes nothing on the hosts). Produces, in the output folder:
      - Hosts.csv, Switches.csv, VMs.csv, Disks.csv, NetworkAdapters.csv  (details, Excel-ready)
      - Encyclopedia-Inventory.csv   (import into Encyclopedia > Inventory > Import CSV)
      - HyperV-Report.md             (paste into an Encyclopedia article, type "Asset sheet")
      - HyperV-Inventory.json        (everything, raw)

.PARAMETER ComputerName
    One or more Hyper-V hosts. Default: local computer.

.PARAMETER OutputPath
    Output folder. Default: .\HyperV-Inventory_<date>

.PARAMETER Delimiter
    CSV delimiter. Default ";" (French / Swiss Excel). Use "," for US Excel.

.PARAMETER NoGuestInfo
    Skip the guest OS / FQDN lookup (KVP), e.g. if WinRM/CIM is blocked.

.EXAMPLE
    .\Get-HyperVInventory.ps1
.EXAMPLE
    .\Get-HyperVInventory.ps1 -ComputerName HV01,HV02 -OutputPath C:\Temp\Inventory

.NOTES
    Run in an elevated PowerShell (Run as administrator), on the host or on a machine with the
    Hyper-V PowerShell module (RSAT). Compatible with Windows PowerShell 5.1 and PowerShell 7.
#>
[CmdletBinding()]
param(
    [string[]]$ComputerName = @($env:COMPUTERNAME),
    [string]$OutputPath = (Join-Path -Path (Get-Location) -ChildPath ("HyperV-Inventory_{0:yyyy-MM-dd_HHmm}" -f (Get-Date))),
    [string]$Delimiter = ';',
    [switch]$NoGuestInfo
)

$ErrorActionPreference = 'Stop'

# ---------------------------------------------------------------- helpers
function Format-Size {
    param([double]$Bytes)
    if (-not $Bytes -or $Bytes -le 0) { return '' }
    if ($Bytes -ge 1TB) { return ('{0:N2} TB' -f ($Bytes / 1TB)) }
    if ($Bytes -ge 1GB) { return ('{0:N1} GB' -f ($Bytes / 1GB)) }
    return ('{0:N0} MB' -f ($Bytes / 1MB))
}

function Format-Mac {
    param([string]$Mac)
    if (-not $Mac -or $Mac -eq '000000000000') { return '' }
    return (($Mac -split '(.{2})' | Where-Object { $_ }) -join ':').ToUpper()
}

function Get-Safe {
    # Runs a script block and returns $null instead of failing (some cmdlets/features are optional).
    param([scriptblock]$Script)
    try { & $Script } catch { $null }
}

function Escape-Md {
    param($Text)
    if ($null -eq $Text) { return '' }
    return ([string]$Text -replace '\|', '\|' -replace "`r?`n", ' ')
}

function Get-GuestKvp {
    # Guest OS name / version / FQDN reported by the integration services (VM must be running).
    param($CimSession, [string]$VMId)
    $result = @{}
    try {
        $cs = Get-CimInstance -CimSession $CimSession -Namespace 'root\virtualization\v2' -ClassName 'Msvm_ComputerSystem' -Filter "Name='$VMId'"
        if (-not $cs) { return $result }
        $kvp = Get-CimAssociatedInstance -CimSession $CimSession -InputObject $cs -ResultClassName 'Msvm_KvpExchangeComponent'
        foreach ($item in @($kvp.GuestIntrinsicExchangeItems)) {
            $xml = [xml]$item
            $name = ($xml.INSTANCE.PROPERTY | Where-Object { $_.NAME -eq 'Name' }).VALUE
            $data = ($xml.INSTANCE.PROPERTY | Where-Object { $_.NAME -eq 'Data' }).VALUE
            if ($name) { $result[$name] = $data }
        }
    } catch { }
    return $result
}

# ---------------------------------------------------------------- checks
if (-not (Get-Module -ListAvailable -Name Hyper-V)) {
    throw "The Hyper-V PowerShell module is not installed. On a server: Install-WindowsFeature Hyper-V-PowerShell. On Windows 10/11: enable 'Hyper-V Module for Windows PowerShell'."
}
Import-Module Hyper-V -ErrorAction Stop

$isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $isAdmin) { Write-Warning 'PowerShell is not elevated: some information may be missing. Use "Run as administrator".' }

New-Item -ItemType Directory -Path $OutputPath -Force | Out-Null

$hostsOut = New-Object System.Collections.Generic.List[object]
$switchOut = New-Object System.Collections.Generic.List[object]
$vmOut = New-Object System.Collections.Generic.List[object]
$diskOut = New-Object System.Collections.Generic.List[object]
$nicOut = New-Object System.Collections.Generic.List[object]
$encOut = New-Object System.Collections.Generic.List[object]
$md = New-Object System.Text.StringBuilder

[void]$md.AppendLine("## Hyper-V inventory")
[void]$md.AppendLine("Generated on $((Get-Date).ToString('yyyy-MM-dd HH:mm')) by Get-HyperVInventory.ps1.")
[void]$md.AppendLine("")

# ---------------------------------------------------------------- per host
foreach ($computer in $ComputerName) {
    Write-Host "== Host $computer" -ForegroundColor Cyan
    try {
        $vmHost = Get-VMHost -ComputerName $computer
    } catch {
        Write-Warning "Cannot reach Hyper-V on ${computer}: $($_.Exception.Message)"
        continue
    }

    $cim = Get-Safe { New-CimSession -ComputerName $computer }
    $os = $null; $csys = $null; $bios = $null; $cpuInfo = $null
    if ($cim) {
        $os = Get-Safe { Get-CimInstance -CimSession $cim -ClassName Win32_OperatingSystem }
        $csys = Get-Safe { Get-CimInstance -CimSession $cim -ClassName Win32_ComputerSystem }
        $bios = Get-Safe { Get-CimInstance -CimSession $cim -ClassName Win32_BIOS }
        $cpuInfo = Get-Safe { @(Get-CimInstance -CimSession $cim -ClassName Win32_Processor) }
    }
    $hostIps = Get-Safe {
        @(Get-CimInstance -CimSession $cim -ClassName Win32_NetworkAdapterConfiguration -Filter 'IPEnabled=TRUE' |
            ForEach-Object { $_.IPAddress } | Where-Object { $_ -match '^\d+\.\d+\.\d+\.\d+$' })
    }

    $hostRow = [pscustomobject]@{
        Host                 = $vmHost.ComputerName
        FQDN                 = $vmHost.FullyQualifiedDomainName
        OperatingSystem      = if ($os) { "$($os.Caption) (build $($os.BuildNumber))" } else { '' }
        Manufacturer         = if ($csys) { $csys.Manufacturer } else { '' }
        Model                = if ($csys) { $csys.Model } else { '' }
        SerialNumber         = if ($bios) { $bios.SerialNumber } else { '' }
        CPU                  = if ($cpuInfo) { ($cpuInfo | Select-Object -First 1).Name.Trim() } else { '' }
        Sockets              = if ($cpuInfo) { $cpuInfo.Count } else { '' }
        Cores                = if ($cpuInfo) { ($cpuInfo | Measure-Object -Property NumberOfCores -Sum).Sum } else { '' }
        LogicalProcessors    = $vmHost.LogicalProcessorCount
        MemoryTotal          = Format-Size $vmHost.MemoryCapacity
        MemoryFree           = if ($os) { Format-Size ([double]$os.FreePhysicalMemory * 1KB) } else { '' }
        IPAddresses          = ($hostIps -join ', ')
        DefaultVMPath        = $vmHost.VirtualMachinePath
        DefaultVHDPath       = $vmHost.VirtualHardDiskPath
        LiveMigrationEnabled = $vmHost.VirtualMachineMigrationEnabled
        NumaSpanning         = $vmHost.NumaSpanningEnabled
        LastBoot             = if ($os) { $os.LastBootUpTime } else { '' }
    }
    $hostsOut.Add($hostRow)

    $encOut.Add([pscustomobject]@{
        'Name' = $hostRow.Host; 'Category' = 'Server'; 'Role' = 'Hyper-V host'
        'IP address' = ($hostIps | Select-Object -First 1); 'VLAN' = ''; 'MAC address' = ''; 'Location' = ''
        'Manufacturer' = $hostRow.Manufacturer; 'Model' = $hostRow.Model; 'Serial number' = $hostRow.SerialNumber
        'OS / Firmware' = $hostRow.OperatingSystem
        'Notes' = "CPU: $($hostRow.CPU) ($($hostRow.Sockets) socket(s), $($hostRow.Cores) cores, $($hostRow.LogicalProcessors) logical). RAM: $($hostRow.MemoryTotal). VM path: $($hostRow.DefaultVMPath). VHD path: $($hostRow.DefaultVHDPath)."
    })

    # Virtual switches
    $switches = @(Get-Safe { Get-VMSwitch -ComputerName $computer })
    foreach ($sw in $switches) {
        $switchOut.Add([pscustomobject]@{
            Host              = $computer
            Name              = $sw.Name
            Type              = [string]$sw.SwitchType
            PhysicalAdapter   = $sw.NetAdapterInterfaceDescription
            SharedWithHostOS  = $sw.AllowManagementOS
            EmbeddedTeaming   = Get-Safe { $sw.EmbeddedTeamingEnabled }
            Notes             = $sw.Notes
        })
    }

    [void]$md.AppendLine("### Host $($hostRow.Host)")
    [void]$md.AppendLine("")
    [void]$md.AppendLine("| Item | Value |")
    [void]$md.AppendLine("|---|---|")
    foreach ($p in 'FQDN', 'OperatingSystem', 'Manufacturer', 'Model', 'SerialNumber', 'CPU', 'Sockets', 'Cores', 'LogicalProcessors', 'MemoryTotal', 'IPAddresses', 'DefaultVMPath', 'DefaultVHDPath') {
        [void]$md.AppendLine("| $p | $(Escape-Md $hostRow.$p) |")
    }
    [void]$md.AppendLine("")
    if ($switches.Count) {
        [void]$md.AppendLine("**Virtual switches**")
        [void]$md.AppendLine("")
        [void]$md.AppendLine("| Switch | Type | Physical adapter | Shared with host |")
        [void]$md.AppendLine("|---|---|---|---|")
        foreach ($sw in $switches) {
            [void]$md.AppendLine("| $(Escape-Md $sw.Name) | $($sw.SwitchType) | $(Escape-Md $sw.NetAdapterInterfaceDescription) | $($sw.AllowManagementOS) |")
        }
        [void]$md.AppendLine("")
    }

    # Virtual machines
    $vms = @(Get-VM -ComputerName $computer | Sort-Object Name)
    [void]$md.AppendLine("**Virtual machines ($($vms.Count))**")
    [void]$md.AppendLine("")
    [void]$md.AppendLine("| VM | State | Gen | vCPU | RAM (startup / assigned) | Disks | IP addresses | Guest OS |")
    [void]$md.AppendLine("|---|---|---|---|---|---|---|---|")
    $mdDetails = New-Object System.Text.StringBuilder

    foreach ($vm in $vms) {
        Write-Host "   - $($vm.Name)"
        $proc = Get-VMProcessor -VM $vm
        $mem = Get-VMMemory -VM $vm
        $kvp = @{}
        if (-not $NoGuestInfo -and $cim -and $vm.State -eq 'Running') { $kvp = Get-GuestKvp -CimSession $cim -VMId $vm.VMId.Guid }

        # --- disks
        $vmDisks = @()
        foreach ($d in @(Get-VMHardDiskDrive -VM $vm)) {
            $vhd = $null
            if ($d.Path) { $vhd = Get-Safe { Get-VHD -Path $d.Path -ComputerName $computer } }
            $row = [pscustomobject]@{
                Host          = $computer
                VM            = $vm.Name
                Controller    = "$($d.ControllerType) $($d.ControllerNumber):$($d.ControllerLocation)"
                Path          = if ($d.Path) { $d.Path } else { "Physical disk $($d.DiskNumber)" }
                Format        = if ($vhd) { [string]$vhd.VhdFormat } else { '' }
                Type          = if ($vhd) { [string]$vhd.VhdType } elseif ($d.DiskNumber -ne $null) { 'Pass-through' } else { '' }
                MaxSize       = if ($vhd) { Format-Size $vhd.Size } else { '' }
                FileSize      = if ($vhd) { Format-Size $vhd.FileSize } else { '' }
                MaxSizeGB     = if ($vhd) { [math]::Round($vhd.Size / 1GB, 1) } else { '' }
                FileSizeGB    = if ($vhd) { [math]::Round($vhd.FileSize / 1GB, 1) } else { '' }
                ParentPath    = if ($vhd) { $vhd.ParentPath } else { '' }
            }
            $diskOut.Add($row)
            $vmDisks += $row
        }
        $dvd = @(Get-Safe { Get-VMDvdDrive -VM $vm } | Where-Object { $_.Path } | ForEach-Object { $_.Path })

        # --- network
        $vmNics = @()
        foreach ($n in @(Get-VMNetworkAdapter -VM $vm)) {
            $vlan = Get-Safe { Get-VMNetworkAdapterVlan -VMNetworkAdapter $n }
            $vlanText = ''
            if ($vlan) {
                switch ([string]$vlan.OperationMode) {
                    'Access' { $vlanText = [string]$vlan.AccessVlanId }
                    'Trunk' { $vlanText = "Trunk (native $($vlan.NativeVlanId), allowed $($vlan.AllowedVlanIdListString))" }
                    'Untagged' { $vlanText = 'Untagged' }
                    default { $vlanText = [string]$vlan.OperationMode }
                }
            }
            $ipv4 = @($n.IPAddresses | Where-Object { $_ -match '^\d+\.\d+\.\d+\.\d+$' })
            $ipv6 = @($n.IPAddresses | Where-Object { $_ -match ':' -and $_ -notmatch '^fe80' })
            $row = [pscustomobject]@{
                Host        = $computer
                VM          = $vm.Name
                Adapter     = $n.Name
                Switch      = $n.SwitchName
                MacAddress  = Format-Mac $n.MacAddress
                DynamicMac  = $n.DynamicMacAddressEnabled
                VLAN        = $vlanText
                IPv4        = ($ipv4 -join ', ')
                IPv6        = ($ipv6 -join ', ')
                Connected   = [bool]$n.Connected
                Status      = ($n.Status -join ', ')
            }
            $nicOut.Add($row)
            $vmNics += $row
        }

        # --- other settings
        $snaps = @(Get-Safe { Get-VMSnapshot -VM $vm })
        $repl = $null
        if ($vm.ReplicationState -and [string]$vm.ReplicationState -ne 'Disabled') { $repl = Get-Safe { Get-VMReplication -VM $vm } }
        $fw = if ($vm.Generation -eq 2) { Get-Safe { Get-VMFirmware -VM $vm } } else { $null }
        $sec = Get-Safe { Get-VMSecurity -VM $vm }
        $ics = @(Get-Safe { Get-VMIntegrationService -VM $vm })
        $icsOff = @($ics | Where-Object { -not $_.Enabled } | ForEach-Object { $_.Name })

        $allIpv4 = @($vmNics | ForEach-Object { if ($_.IPv4) { $_.IPv4 -split ', ' } } | Where-Object { $_ })
        $guestOs = if ($kvp['OSName']) { "$($kvp['OSName']) $($kvp['OSVersion'])".Trim() } else { '' }
        $totalDisk = ($vmDisks | Where-Object { $_.MaxSizeGB -ne '' } | Measure-Object -Property MaxSizeGB -Sum).Sum

        $vmRow = [pscustomobject]@{
            Host                 = $computer
            VM                   = $vm.Name
            State                = [string]$vm.State
            Uptime               = if ($vm.Uptime.TotalSeconds -gt 0) { '{0}d {1:hh\:mm}' -f $vm.Uptime.Days, $vm.Uptime } else { '' }
            Generation           = $vm.Generation
            ConfigVersion        = $vm.Version
            GuestOS              = $guestOs
            GuestFQDN            = $kvp['FullyQualifiedDomainName']
            vCPU                 = $proc.Count
            CPUReservePct        = $proc.Reserve
            CPULimitPct          = $proc.Maximum
            CPUCompatibilityMode = $proc.CompatibilityForMigrationEnabled
            DynamicMemory        = $mem.DynamicMemoryEnabled
            MemoryStartup        = Format-Size $mem.Startup
            MemoryMinimum        = if ($mem.DynamicMemoryEnabled) { Format-Size $mem.Minimum } else { '' }
            MemoryMaximum        = if ($mem.DynamicMemoryEnabled) { Format-Size $mem.Maximum } else { '' }
            MemoryAssigned       = Format-Size $vm.MemoryAssigned
            MemoryDemand         = Format-Size $vm.MemoryDemand
            DiskCount            = $vmDisks.Count
            DiskTotalGB          = $totalDisk
            Disks                = (($vmDisks | ForEach-Object { "$(Split-Path $_.Path -Leaf) ($($_.MaxSize) $($_.Type))" }) -join ' | ')
            DVD                  = ($dvd -join ' | ')
            NetworkAdapters      = $vmNics.Count
            Switches             = (($vmNics | ForEach-Object { $_.Switch } | Select-Object -Unique) -join ', ')
            IPv4                 = ($allIpv4 -join ', ')
            VLANs                = (($vmNics | ForEach-Object { $_.VLAN } | Where-Object { $_ } | Select-Object -Unique) -join ', ')
            MACs                 = (($vmNics | ForEach-Object { $_.MacAddress } | Where-Object { $_ }) -join ', ')
            SecureBoot           = if ($fw) { [string]$fw.SecureBoot } else { '' }
            SecureBootTemplate   = if ($fw) { $fw.SecureBootTemplate } else { '' }
            vTPM                 = if ($sec) { $sec.TpmEnabled } else { '' }
            Checkpoints          = $snaps.Count
            CheckpointNames      = (($snaps | ForEach-Object { "$($_.Name) ($($_.CreationTime.ToString('yyyy-MM-dd')))" }) -join ' | ')
            CheckpointType       = [string]$vm.CheckpointType
            Replication          = [string]$vm.ReplicationState
            ReplicaServer        = if ($repl) { $repl.ReplicaServer } else { '' }
            ReplicationHealth    = [string]$vm.ReplicationHealth
            AutomaticStart       = "$($vm.AutomaticStartAction) (delay $($vm.AutomaticStartDelay)s)"
            AutomaticStop        = [string]$vm.AutomaticStopAction
            IntegrationServicesOff = ($icsOff -join ', ')
            IntegrationVersion   = $vm.IntegrationServicesVersion
            ConfigPath           = $vm.ConfigurationLocation
            CheckpointPath       = $vm.SnapshotFileLocation
            Created              = $vm.CreationTime
            VMId                 = $vm.VMId.Guid
            Notes                = $vm.Notes
        }
        $vmOut.Add($vmRow)

        $ramText = if ($mem.DynamicMemoryEnabled) { "$($vmRow.MemoryStartup) dynamic ($($vmRow.MemoryMinimum)-$($vmRow.MemoryMaximum))" } else { "$($vmRow.MemoryStartup) static" }
        $encOut.Add([pscustomobject]@{
            'Name' = $vm.Name; 'Category' = 'Virtual machine'
            'Role' = (($vm.Notes -split "`r?`n") | Select-Object -First 1)
            'IP address' = ($allIpv4 | Select-Object -First 1); 'VLAN' = $vmRow.VLANs
            'MAC address' = ($vmNics | Select-Object -First 1).MacAddress
            'Location' = "Hyper-V host $computer"; 'Manufacturer' = 'Microsoft Hyper-V'
            'Model' = "Generation $($vm.Generation) VM (config $($vm.Version))"; 'Serial number' = ''
            'OS / Firmware' = $guestOs
            'Notes' = "vCPU: $($proc.Count). RAM: $ramText. Disks: $($vmRow.Disks). Switch: $($vmRow.Switches). IPs: $($vmRow.IPv4). Checkpoints: $($snaps.Count). Replication: $($vmRow.Replication). Auto start: $($vmRow.AutomaticStart)."
        })

        [void]$md.AppendLine("| $(Escape-Md $vm.Name) | $($vm.State) | $($vm.Generation) | $($proc.Count) | $($vmRow.MemoryStartup) / $($vmRow.MemoryAssigned) | $($vmDisks.Count) ($totalDisk GB) | $(Escape-Md $vmRow.IPv4) | $(Escape-Md $guestOs) |")

        # detailed section per VM
        [void]$mdDetails.AppendLine("#### $($vm.Name)")
        if ($vm.Notes) { [void]$mdDetails.AppendLine("> $(Escape-Md $vm.Notes)"); [void]$mdDetails.AppendLine("") }
        [void]$mdDetails.AppendLine("- **State:** $($vm.State) - Generation $($vm.Generation) - config version $($vm.Version)")
        [void]$mdDetails.AppendLine("- **Processor:** $($proc.Count) vCPU (reserve $($proc.Reserve)%, limit $($proc.Maximum)%)")
        [void]$mdDetails.AppendLine("- **Memory:** $ramText - assigned $($vmRow.MemoryAssigned)")
        [void]$mdDetails.AppendLine("- **Automatic start / stop:** $($vmRow.AutomaticStart) / $($vmRow.AutomaticStop)")
        [void]$mdDetails.AppendLine("- **Checkpoints:** $($snaps.Count) ($($vmRow.CheckpointType))$(if ($snaps.Count) { ' - ' + (Escape-Md $vmRow.CheckpointNames) })")
        [void]$mdDetails.AppendLine("- **Replication:** $($vmRow.Replication)$(if ($vmRow.ReplicaServer) { ' to ' + $vmRow.ReplicaServer })")
        if ($fw) { [void]$mdDetails.AppendLine("- **Secure Boot:** $($vmRow.SecureBoot) ($($vmRow.SecureBootTemplate)) - vTPM: $($vmRow.vTPM)") }
        [void]$mdDetails.AppendLine("- **Files:** $(Escape-Md $vm.ConfigurationLocation)")
        [void]$mdDetails.AppendLine("")
        if ($vmDisks.Count) {
            [void]$mdDetails.AppendLine("| Disk | Controller | Format / type | Max size | Used on disk |")
            [void]$mdDetails.AppendLine("|---|---|---|---|---|")
            foreach ($d in $vmDisks) { [void]$mdDetails.AppendLine("| $(Escape-Md $d.Path) | $($d.Controller) | $($d.Format) $($d.Type) | $($d.MaxSize) | $($d.FileSize) |") }
            [void]$mdDetails.AppendLine("")
        }
        if ($vmNics.Count) {
            [void]$mdDetails.AppendLine("| Adapter | Switch | VLAN | MAC | IPv4 |")
            [void]$mdDetails.AppendLine("|---|---|---|---|---|")
            foreach ($n in $vmNics) { [void]$mdDetails.AppendLine("| $(Escape-Md $n.Adapter) | $(Escape-Md $n.Switch) | $(Escape-Md $n.VLAN) | $($n.MacAddress) | $($n.IPv4) |") }
            [void]$mdDetails.AppendLine("")
        }
    }
    [void]$md.AppendLine("")
    [void]$md.AppendLine("### VM details - $($hostRow.Host)")
    [void]$md.AppendLine("")
    [void]$md.Append($mdDetails.ToString())

    if ($cim) { Remove-CimSession $cim }
}

# ---------------------------------------------------------------- exports
$csv = @{ NoTypeInformation = $true; Delimiter = $Delimiter; Encoding = 'UTF8' }
$hostsOut | Export-Csv -Path (Join-Path $OutputPath 'Hosts.csv') @csv
$switchOut | Export-Csv -Path (Join-Path $OutputPath 'Switches.csv') @csv
$vmOut | Export-Csv -Path (Join-Path $OutputPath 'VMs.csv') @csv
$diskOut | Export-Csv -Path (Join-Path $OutputPath 'Disks.csv') @csv
$nicOut | Export-Csv -Path (Join-Path $OutputPath 'NetworkAdapters.csv') @csv
$encOut | Select-Object 'Name', 'Category', 'Role', 'IP address', 'VLAN', 'MAC address', 'Location', 'Manufacturer', 'Model', 'Serial number', 'OS / Firmware', 'Notes' |
    Export-Csv -Path (Join-Path $OutputPath 'Encyclopedia-Inventory.csv') @csv

[System.IO.File]::WriteAllText((Join-Path $OutputPath 'HyperV-Report.md'), $md.ToString(), (New-Object System.Text.UTF8Encoding($false)))

[pscustomobject]@{
    GeneratedAt = (Get-Date).ToString('o'); Hosts = $hostsOut; Switches = $switchOut
    VMs = $vmOut; Disks = $diskOut; NetworkAdapters = $nicOut
} | ConvertTo-Json -Depth 5 | Set-Content -Path (Join-Path $OutputPath 'HyperV-Inventory.json') -Encoding UTF8

Write-Host ""
Write-Host "Done: $($hostsOut.Count) host(s), $($vmOut.Count) VM(s), $($diskOut.Count) disk(s), $($nicOut.Count) network adapter(s)." -ForegroundColor Green
Write-Host "Output folder: $OutputPath"
$vmOut | Format-Table VM, State, vCPU, MemoryStartup, MemoryAssigned, DiskTotalGB, IPv4, GuestOS -AutoSize
