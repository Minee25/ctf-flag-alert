function Send-FlagToast {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory)]
        [ValidatePattern('\S')]
        [string]$Flag,

        [ValidateNotNullOrEmpty()]
        [string]$Title = 'Untitled Challenge',

        [ValidateNotNullOrEmpty()]
        [string]$Category = 'General Skills',

        [ValidateRange(0, [int]::MaxValue)]
        [int]$Duration
    )

    $inbox = Join-Path $PSScriptRoot 'data\inbox'
    [void][IO.Directory]::CreateDirectory($inbox)

    $payload = [ordered]@{ category = $Category; title = $Title; flag = $Flag }
    if ($PSBoundParameters.ContainsKey('Duration')) {
        $payload.duration = $Duration
    }

    $timestamp = [DateTime]::UtcNow.ToString('yyyyMMddHHmmssfffffff', [Globalization.CultureInfo]::InvariantCulture)
    $name = $timestamp + '-' + [Guid]::NewGuid().ToString('N')
    $temporary = Join-Path $inbox ($name + '.tmp')
    $destination = Join-Path $inbox ($name + '.json')
    $json = $payload | ConvertTo-Json -Compress
    try {
        [IO.File]::WriteAllText($temporary, $json, [Text.UTF8Encoding]::new($false))
        [IO.File]::Move($temporary, $destination)
    } finally {
        if ([IO.File]::Exists($temporary)) {
            [IO.File]::Delete($temporary)
        }
    }
}

Export-ModuleMember -Function Send-FlagToast
