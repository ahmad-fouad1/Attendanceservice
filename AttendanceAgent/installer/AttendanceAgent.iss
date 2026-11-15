; Inno Setup 6 script for AttendanceAgent-Setup.exe (requires Inno Setup 6.3 or later).
; Compiled by build.ps1:  ISCC /DAppVersion=<x.y.z> /DSourceDir=<dist\AttendanceAgent> /O<output> AttendanceAgent.iss
;
; Command-line options (in addition to the standard Inno Setup ones):
;   /CONFIGFILE=<path>  Use a prepared config.json (same schema as config.example.json) instead
;                       of the settings pages. Required for a silent first install.
;   /REPLACECONFIG      Silent mode only: replace an existing configuration with /CONFIGFILE.
;                       The current file is backed up to backups\ first.
; Custom exit codes: 20 = installed but the service did not start;
;                    21 = update failed and the previous version was restored.

#if Ver < EncodeVer(6, 3, 0)
  #error Inno Setup 6.3 or later is required.
#endif
#ifndef AppVersion
  #error Pass /DAppVersion=<version> (build.ps1 does this).
#endif
#ifndef SourceDir
  #define SourceDir "..\dist\AttendanceAgent"
#endif

#define AppName "Pharmacy Attendance Collection Agent"
#define ServiceName "PharmacyAttendanceAgent"
#define LegacyServiceName "AttendanceAgent"
#define WrapperExe "PharmacyAttendanceAgentService.exe"
#define AgentExe "AttendanceAgent.exe"
; Service SID of NT SERVICE\PharmacyAttendanceAgent (sc.exe showsid). Used instead of account
; names so the ACLs also work on non-English Windows.
#define ServiceSid "S-1-5-80-2644866710-761362957-4180042961-2981732782-773661899"

[Setup]
AppId={{0A5CF09A-2D94-46DB-918E-7D0CB551F0D9}
AppName={#AppName}
AppVersion={#AppVersion}
AppVerName={#AppName} {#AppVersion}
AppPublisher=Pharmacy
VersionInfoVersion={#AppVersion}
VersionInfoDescription={#AppName} Setup
DefaultDirName={commonpf64}\{#ServiceName}
UsePreviousAppDir=no
DisableDirPage=yes
DisableProgramGroupPage=yes
PrivilegesRequired=admin
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
MinVersion=10.0
OutputBaseFilename=AttendanceAgent-Setup
Compression=lzma2/max
SolidCompression=yes
WizardStyle=modern
SetupLogging=yes
CloseApplications=no
RestartApplications=no
AllowCancelDuringInstall=no
UninstallDisplayName={#AppName}
UninstallDisplayIcon={app}\{#AgentExe}

[Languages]
Name: "english"; MessagesFile: "compiler:Default.isl"

[InstallDelete]
; Remove the previous frozen runtime so no stale modules survive an update (a copy is kept in
; rollback\app first, see PrepareToInstall).
Type: filesandordirs; Name: "{app}\_internal"

[Files]
Source: "{#SourceDir}\*"; DestDir: "{app}"; Excludes: "config.json"; Flags: ignoreversion recursesubdirs createallsubdirs

[Dirs]
Name: "{commonappdata}\{#ServiceName}"; Flags: uninsneveruninstall
Name: "{commonappdata}\{#ServiceName}\logs"; Flags: uninsneveruninstall
Name: "{commonappdata}\{#ServiceName}\logs\service"; Flags: uninsneveruninstall
Name: "{commonappdata}\{#ServiceName}\backups"; Flags: uninsneveruninstall
Name: "{commonappdata}\{#ServiceName}\quarantine"; Flags: uninsneveruninstall

[UninstallDelete]
Type: dirifempty; Name: "{app}"

[Code]
const
  SC_MANAGER_CONNECT = $0001;
  SERVICE_QUERY_STATUS = $0004;
  SERVICE_START = $0010;
  SERVICE_STOP = $0020;
  SERVICE_CONTROL_STOP = $00000001;
  SERVICE_STOPPED = 1;
  SERVICE_STOP_PENDING = 3;
  SERVICE_RUNNING = 4;
  EXIT_START_FAILED = 20;
  EXIT_ROLLED_BACK = 21;

type
  TServiceStatus = record
    dwServiceType: Cardinal;
    dwCurrentState: Cardinal;
    dwControlsAccepted: Cardinal;
    dwWin32ExitCode: Cardinal;
    dwServiceSpecificExitCode: Cardinal;
    dwCheckPoint: Cardinal;
    dwWaitHint: Cardinal;
  end;

function OpenSCManager(lpMachineName, lpDatabaseName: String; dwDesiredAccess: Cardinal): THandle;
  external 'OpenSCManagerW@advapi32.dll stdcall';
function OpenService(hSCManager: THandle; lpServiceName: String; dwDesiredAccess: Cardinal): THandle;
  external 'OpenServiceW@advapi32.dll stdcall';
function CloseServiceHandle(hSCObject: THandle): Boolean;
  external 'CloseServiceHandle@advapi32.dll stdcall';
function QueryServiceStatus(hService: THandle; var ServiceStatus: TServiceStatus): Boolean;
  external 'QueryServiceStatus@advapi32.dll stdcall';
function ControlService(hService: THandle; dwControl: Cardinal; var ServiceStatus: TServiceStatus): Boolean;
  external 'ControlService@advapi32.dll stdcall';

var
  ConfigModePage: TInputOptionWizardPage;
  DevicePage: TInputQueryWizardPage;
  ApiPage: TInputQueryWizardPage;
  ConfigFileParam: String;
  ExistingConfig, LegacyConfig, LegacyService, ServiceExisted: Boolean;
  RollbackReady, InstallFailed, RolledBack: Boolean;
  PreviousVersion, FailureMessage, Warnings, HealthSummary: String;
  CapturedOutput: String;

{ ---------- paths and small helpers ---------- }

function DataDir: String;
begin
  Result := ExpandConstant('{commonappdata}\{#ServiceName}');
end;

function LegacyDataDir: String;
begin
  Result := ExpandConstant('{commonappdata}\AttendanceAgent');
end;

function RollbackDir: String;
begin
  Result := DataDir + '\rollback\app';
end;

function AgentPath: String;
begin
  Result := ExpandConstant('{app}\{#AgentExe}');
end;

function SysTool(const Name: String): String;
begin
  Result := ExpandConstant('{sys}\') + Name;
end;

function HasSwitch(const Name: String): Boolean;
var
  I: Integer;
begin
  Result := False;
  for I := 1 to ParamCount do
    if CompareText(ParamStr(I), '/' + Name) = 0 then
    begin
      Result := True;
      Exit;
    end;
end;

function Shorten(const S: String; MaxLen: Integer): String;
begin
  Result := Trim(S);
  if Length(Result) > MaxLen then
    Result := Copy(Result, 1, MaxLen) + ' ...';
end;

procedure SetStatus(const S: String);
begin
  Log(S);
  WizardForm.StatusLabel.Caption := S;
end;

procedure CaptureLine(const S: String; const Error, FirstLine: Boolean);
begin
  if Error then
    Log('Output could not be read: ' + S)
  else
  begin
    Log('  | ' + S);
    CapturedOutput := CapturedOutput + S + #13#10;
  end;
end;

{ Runs a console program hidden, logging and returning its output. -1 = could not start. }
function RunCapture(const Filename, Params: String; var Output: String): Integer;
var
  ResultCode: Integer;
begin
  CapturedOutput := '';
  Log('Running: "' + Filename + '" ' + Params);
  try
    if not ExecAndLogOutput(Filename, Params, '', SW_SHOWNORMAL, ewWaitUntilTerminated, ResultCode, @CaptureLine) then
    begin
      Output := 'Could not start ' + Filename + ': ' + SysErrorMessage(ResultCode);
      Result := -1;
      Exit;
    end;
  except
    Output := 'Could not start ' + Filename + ': ' + GetExceptionMessage;
    Result := -1;
    Exit;
  end;
  Output := CapturedOutput;
  Result := ResultCode;
  Log('Exit code: ' + IntToStr(ResultCode));
end;

function RunAgent(const Params: String; var Output: String): Integer;
begin
  Result := RunCapture(AgentPath, Params, Output);
end;

{ ---------- Windows service control (advapi32) ---------- }

function ServiceState(const Name: String): Integer;
var
  Manager, Service: THandle;
  Status: TServiceStatus;
begin
  Result := -1;
  Manager := OpenSCManager('', 'ServicesActive', SC_MANAGER_CONNECT);
  if Manager = 0 then
    Exit;
  try
    Service := OpenService(Manager, Name, SERVICE_QUERY_STATUS);
    if Service <> 0 then
    try
      if QueryServiceStatus(Service, Status) then
        Result := Status.dwCurrentState;
    finally
      CloseServiceHandle(Service);
    end;
  finally
    CloseServiceHandle(Manager);
  end;
end;

function ServiceExists(const Name: String): Boolean;
begin
  Result := ServiceState(Name) <> -1;
end;

function StopServiceAndWait(const Name: String; TimeoutSeconds: Integer): Boolean;
var
  Manager, Service: THandle;
  Status: TServiceStatus;
  State, Waited: Integer;
begin
  State := ServiceState(Name);
  if (State = -1) or (State = SERVICE_STOPPED) then
  begin
    Result := True;
    Exit;
  end;
  Log('Stopping service ' + Name);
  if State <> SERVICE_STOP_PENDING then
  begin
    Manager := OpenSCManager('', 'ServicesActive', SC_MANAGER_CONNECT);
    if Manager <> 0 then
    try
      Service := OpenService(Manager, Name, SERVICE_STOP or SERVICE_QUERY_STATUS);
      if Service <> 0 then
      try
        if not ControlService(Service, SERVICE_CONTROL_STOP, Status) then
          Log('ControlService(STOP) failed: ' + SysErrorMessage(DLLGetLastError));
      finally
        CloseServiceHandle(Service);
      end;
    finally
      CloseServiceHandle(Manager);
    end;
  end;
  Waited := 0;
  repeat
    State := ServiceState(Name);
    if (State = -1) or (State = SERVICE_STOPPED) then
    begin
      Result := True;
      Exit;
    end;
    Sleep(1000);
    Waited := Waited + 1;
  until Waited >= TimeoutSeconds;
  Log('Service ' + Name + ' did not stop within ' + IntToStr(TimeoutSeconds) + ' seconds');
  Result := False;
end;

function StartServiceCmd(const Name: String; var Output: String): Boolean;
var
  Code: Integer;
begin
  Code := RunCapture(SysTool('sc.exe'), 'start ' + Name, Output);
  { 1056 = ERROR_SERVICE_ALREADY_RUNNING }
  Result := (Code = 0) or (Code = 1056);
end;

{ Waits until the agent itself reports state "running" in status.json (exit 0 healthy, 1 degraded). }
function WaitForAgentRunning(TimeoutSeconds: Integer; var Output: String): Boolean;
var
  Waited, Code: Integer;
begin
  Result := False;
  Waited := 0;
  repeat
    Sleep(2000);
    Waited := Waited + 2;
    Code := RunAgent('status', Output);
    if (Code = 0) or (Code = 1) then
    begin
      if Code = 0 then
        HealthSummary := 'healthy'
      else
        HealthSummary := 'running, but the last cycle reported a problem (see status below)';
      Result := True;
      Exit;
    end;
    if ServiceState('{#ServiceName}') = SERVICE_STOPPED then
    begin
      { WinSW exits when the agent exits; give status.json a moment to record why. }
      Sleep(1000);
      RunAgent('status', Output);
      Exit;
    end;
  until Waited >= TimeoutSeconds;
end;

{ ---------- configuration ---------- }

function JsonString(const S: String): String;
var
  I: Integer;
  C: Char;
begin
  Result := '"';
  for I := 1 to Length(S) do
  begin
    C := S[I];
    if C = '"' then
      Result := Result + '\"'
    else if C = '\' then
      Result := Result + '\\'
    else if Ord(C) < 32 then
      Result := Result + Format('\u%.4x', [Ord(C)])
    else
      Result := Result + C;
  end;
  Result := Result + '"';
end;

function HasControlOrSpace(const S: String; AllowInnerSpace: Boolean): Boolean;
var
  I: Integer;
begin
  Result := False;
  for I := 1 to Length(S) do
    if (Ord(S[I]) < 32) or (Ord(S[I]) = 127) or ((not AllowInnerSpace) and (S[I] = ' ')) then
    begin
      Result := True;
      Exit;
    end;
end;

function ValidIdentifier(const Caption, Value: String): Boolean;
begin
  Result := False;
  if Value = '' then
    MsgBox(Caption + ' is required.', mbError, MB_OK)
  else if (Value <> Trim(Value)) or HasControlOrSpace(Value, True) or (Length(Value) > 128) then
    MsgBox(Caption + ' must be at most 128 characters, without leading/trailing spaces or control characters.', mbError, MB_OK)
  else if Pos('REPLACE', Uppercase(Value)) = 1 then
    MsgBox(Caption + ' still contains a placeholder value.', mbError, MB_OK)
  else
    Result := True;
end;

function ValidIPv4(const Value: String): Boolean;
var
  Rest, Part: String;
  Count, Dot, N: Integer;
begin
  Result := False;
  Rest := Value + '.';
  Count := 0;
  while Rest <> '' do
  begin
    Dot := Pos('.', Rest);
    Part := Copy(Rest, 1, Dot - 1);
    Delete(Rest, 1, Dot);
    if (Part = '') or (Length(Part) > 3) then
      Exit;
    N := StrToIntDef(Part, -1);
    if (N < 0) or (N > 255) or (IntToStr(N) <> Part) then
      Exit;
    Count := Count + 1;
  end;
  Result := Count = 4;
end;

function ValidIntRange(const Caption, Value: String; Low, High: Integer): Boolean;
var
  N: Integer;
begin
  N := StrToIntDef(Trim(Value), -1);
  Result := (Trim(Value) <> '') and (IntToStr(N) = Trim(Value)) and (N >= Low) and (N <= High);
  if not Result then
    MsgBox(Format('%s must be a whole number from %d to %d.', [Caption, Low, High]), mbError, MB_OK);
end;

function ValidApiUrl(const Value: String): Boolean;
var
  Lower: String;
begin
  Lower := Lowercase(Value);
  Result := False;
  if (Value = '') or HasControlOrSpace(Value, False) then
    MsgBox('API URL is required and must not contain spaces.', mbError, MB_OK)
  else if Pos('@', Value) > 0 then
    MsgBox('API URL must not contain a user name or password.', mbError, MB_OK)
  else if not ((Pos('https://', Lower) = 1) or (Pos('http://localhost', Lower) = 1) or
               (Pos('http://127.0.0.1', Lower) = 1) or (Pos('http://[::1]', Lower) = 1)) then
    MsgBox('API URL must start with https:// (plain http is only allowed for localhost).', mbError, MB_OK)
  else
    Result := True;
end;

function ValidToken(const Value: String): Boolean;
begin
  Result := (Length(Value) >= 32) and (Length(Value) <= 512) and not HasControlOrSpace(Value, False);
  if not Result then
    MsgBox('The branch API token must be 32 to 512 characters with no spaces.', mbError, MB_OK);
end;

function ReplaceRequested: Boolean;
begin
  if WizardSilent then
    Result := HasSwitch('REPLACECONFIG')
  else
    Result := (ConfigModePage <> nil) and ConfigModePage.Values[1];
end;

{ keep | migrate | wizard | file }
function ConfigAction: String;
begin
  if (ExistingConfig or LegacyConfig) and not ReplaceRequested then
  begin
    if ExistingConfig then
      Result := 'keep'
    else
      Result := 'migrate';
  end
  else if ConfigFileParam <> '' then
    Result := 'file'
  else
    Result := 'wizard';
end;

function WriteStagedConfig(const Path: String): Boolean;
var
  Lines: TArrayOfString;
begin
  SetArrayLength(Lines, 18);
  Lines[0] := '{';
  Lines[1] := '  "branch_id": ' + JsonString(DevicePage.Values[0]) + ',';
  Lines[2] := '  "device_id": ' + JsonString(DevicePage.Values[1]) + ',';
  Lines[3] := '  "device_model": "ZKTeco K30",';
  Lines[4] := '  "device_ip": ' + JsonString(Trim(DevicePage.Values[2])) + ',';
  Lines[5] := '  "device_port": ' + IntToStr(StrToInt(Trim(DevicePage.Values[3]))) + ',';
  Lines[6] := '  "device_comm_password": ' + IntToStr(StrToInt(Trim(DevicePage.Values[4]))) + ',';
  Lines[7] := '  "device_timeout_seconds": 15,';
  Lines[8] := '  "api_url": ' + JsonString(Trim(ApiPage.Values[0])) + ',';
  Lines[9] := '  "api_token": ' + JsonString(ApiPage.Values[1]) + ',';
  Lines[10] := '  "timezone": "Africa/Cairo",';
  Lines[11] := '  "initial_lookback_hours": 24,';
  Lines[12] := '  "overlap_hours": 24,';
  Lines[13] := '  "batch_size": 200,';
  Lines[14] := '  "http_timeout_seconds": 45,';
  Lines[15] := '  "clock_skew_warning_seconds": 120,';
  Lines[16] := '  "poll_interval_seconds": 300';
  Lines[17] := '}';
  Result := SaveStringsToUTF8File(Path, Lines, False);
end;

{ ---------- wizard ---------- }

function InitializeSetup: Boolean;
begin
  Result := True;
  ConfigFileParam := ExpandConstant('{param:CONFIGFILE|}');
  ExistingConfig := FileExists(DataDir + '\config.json');
  LegacyConfig := (not ExistingConfig) and FileExists(LegacyDataDir + '\config.json');
  LegacyService := ServiceExists('{#LegacyServiceName}');
  ServiceExisted := ServiceExists('{#ServiceName}');
  Log(Format('Existing config: %d, legacy config: %d, legacy service: %d, service installed: %d', [
    Ord(ExistingConfig), Ord(LegacyConfig), Ord(LegacyService), Ord(ServiceExisted)]));

  if (ConfigFileParam <> '') and not FileExists(ConfigFileParam) then
  begin
    SuppressibleMsgBox('The file given with /CONFIGFILE was not found:' + #13#10 + ConfigFileParam, mbCriticalError, MB_OK, IDOK);
    Result := False;
  end
  else if WizardSilent and (ConfigFileParam = '') and (HasSwitch('REPLACECONFIG') or not (ExistingConfig or LegacyConfig)) then
  begin
    SuppressibleMsgBox('A silent installation without an existing configuration (or with /REPLACECONFIG) requires /CONFIGFILE=<path to config.json>.', mbCriticalError, MB_OK, IDOK);
    Result := False;
  end;
end;

procedure InitializeWizard;
var
  Where: String;
begin
  if ExistingConfig then
    Where := 'This PC already has a configuration at ' + DataDir + '\config.json.'
  else
    Where := 'This PC has a configuration from version 1.x at ' + LegacyDataDir + '\config.json. Keeping it copies it (and the 1.x database) into ' + DataDir + '; the original files are left untouched.';

  ConfigModePage := CreateInputOptionPage(wpWelcome, 'Existing configuration',
    'Choose what to do with this branch''s configuration.',
    Where + #13#10#13#10 + 'Attendance data, pending records, and backups are kept in every case.', True, False);
  ConfigModePage.Add('Keep the existing configuration (recommended)');
  ConfigModePage.Add('Replace it with new settings (the current file is backed up first)');
  ConfigModePage.Values[0] := True;

  DevicePage := CreateInputQueryPage(ConfigModePage.ID, 'Branch and fingerprint device',
    'Identify this branch and its ZKTeco fingerprint device.',
    'These values must match the branch and device registered on the central attendance server.');
  DevicePage.Add('Branch ID:', False);
  DevicePage.Add('Device ID:', False);
  DevicePage.Add('Device IP address:', False);
  DevicePage.Add('Device port:', False);
  DevicePage.Add('Device communication password (0 if none):', False);
  DevicePage.Values[1] := 'K30-BRANCH-01';
  DevicePage.Values[2] := '192.168.1.201';
  DevicePage.Values[3] := '4370';
  DevicePage.Values[4] := '0';

  ApiPage := CreateInputQueryPage(DevicePage.ID, 'Central attendance API',
    'Where this branch sends attendance records.',
    'The branch token is encrypted with Windows DPAPI on this PC and the configuration folder is restricted to administrators and the service.');
  ApiPage.Add('Ingest API URL (for example https://server/api/v1/attendance/ingest):', False);
  ApiPage.Add('Branch API token:', True);
end;

function ShouldSkipPage(PageID: Integer): Boolean;
begin
  Result := False;
  if PageID = ConfigModePage.ID then
    Result := not (ExistingConfig or LegacyConfig)
  else if (PageID = DevicePage.ID) or (PageID = ApiPage.ID) then
    Result := ConfigAction <> 'wizard';
end;

function NextButtonClick(CurPageID: Integer): Boolean;
begin
  Result := True;
  if (CurPageID = ConfigModePage.ID) and ConfigModePage.Values[1] then
    Result := MsgBox('The current configuration will be backed up to ' + DataDir + '\backups and replaced with new settings.' + #13#10#13#10 + 'Replace the configuration?',
      mbConfirmation, MB_YESNO or MB_DEFBUTTON2) = IDYES
  else if CurPageID = DevicePage.ID then
  begin
    Result := ValidIdentifier('Branch ID', DevicePage.Values[0]) and
              ValidIdentifier('Device ID', DevicePage.Values[1]);
    if Result and not ValidIPv4(Trim(DevicePage.Values[2])) then
    begin
      MsgBox('Device IP address must be an IPv4 address such as 192.168.1.201.', mbError, MB_OK);
      Result := False;
    end;
    Result := Result and ValidIntRange('Device port', DevicePage.Values[3], 1, 65535) and
              ValidIntRange('Device communication password', DevicePage.Values[4], 0, 999999999);
  end
  else if CurPageID = ApiPage.ID then
    Result := ValidApiUrl(Trim(ApiPage.Values[0])) and ValidToken(ApiPage.Values[1]);
end;

function UpdateReadyMemo(Space, NewLine, MemoUserInfoInfo, MemoDirInfo, MemoTypeInfo,
  MemoComponentsInfo, MemoGroupInfo, MemoTasksInfo: String): String;
var
  Action: String;
begin
  if ServiceExisted then
    Result := 'Update the installed service (it is stopped, the database is backed up, and the current version is kept for rollback).'
  else
    Result := 'New installation.';
  Result := Result + NewLine + NewLine + 'Program files:' + NewLine + Space + ExpandConstant('{app}');
  Result := Result + NewLine + 'Data, configuration, and logs (always preserved):' + NewLine + Space + DataDir;
  Action := ConfigAction;
  Result := Result + NewLine + NewLine + 'Configuration:' + NewLine + Space;
  if Action = 'keep' then
    Result := Result + 'Keep the existing configuration'
  else if Action = 'migrate' then
    Result := Result + 'Copy the version 1.x configuration and database'
  else if Action = 'file' then
    Result := Result + 'Install from ' + ConfigFileParam
  else
    Result := Result + 'Branch ' + DevicePage.Values[0] + ', device ' + DevicePage.Values[1] + ' at ' + Trim(DevicePage.Values[2]) + ':' + Trim(DevicePage.Values[3]);
  if (ExistingConfig or LegacyConfig) and (Action <> 'keep') and (Action <> 'migrate') then
    Result := Result + ' (replaces the current file after backing it up)';
  if LegacyService then
    Result := Result + NewLine + NewLine + 'The version 1.x service "{#LegacyServiceName}" will be stopped and disabled (not deleted).';
  Result := Result + NewLine + NewLine + 'Service:' + NewLine + Space + '{#ServiceName}, automatic (delayed) start, account NT SERVICE\{#ServiceName}';
end;

{ ---------- before files are copied ---------- }

function PrepareToInstall(var NeedsRestart: Boolean): String;
var
  VersionText: AnsiString;
  Output, Text: String;
  Code: Integer;
begin
  Result := '';
  if LegacyService then
  begin
    if SuppressibleMsgBox('The version 1.x attendance service "{#LegacyServiceName}" is installed on this PC.' + #13#10#13#10 +
      'Setup will stop it and set it to Disabled so that two agents never read the device at the same time. Its configuration and database are copied, not moved; nothing is deleted.' + #13#10#13#10 + 'Continue?',
      mbConfirmation, MB_YESNO, IDYES) <> IDYES then
    begin
      Result := 'Setup was cancelled. The version 1.x service must be stopped before this version is installed.';
      Exit;
    end;
    if not StopServiceAndWait('{#LegacyServiceName}', 300) then
    begin
      Result := 'The version 1.x service "{#LegacyServiceName}" did not stop. Stop it in services.msc and run Setup again.';
      Exit;
    end;
    RunCapture(SysTool('sc.exe'), 'config {#LegacyServiceName} start= disabled', Text);
  end;

  if ServiceExisted then
  begin
    if LoadStringFromFile(ExpandConstant('{app}\VERSION.txt'), VersionText) then
      PreviousVersion := Trim(String(VersionText))
    else
      PreviousVersion := 'unknown';
    Log('Updating from version ' + PreviousVersion);
    if not StopServiceAndWait('{#ServiceName}', 300) then
    begin
      Result := 'The {#ServiceName} service did not stop within 5 minutes. Nothing was changed. Check ' + DataDir + '\logs and try again.';
      Exit;
    end;
    if FileExists(AgentPath) then
    begin
      Code := RunAgent('backup --reason preupdate', Text);
      if Code <> 0 then
      begin
        StartServiceCmd('{#ServiceName}', Output);
        Result := 'The pre-update database backup failed, so nothing was changed and the service was restarted.' + #13#10#13#10 + Shorten(Text, 1500);
        Exit;
      end;
      ForceDirectories(RollbackDir);
      Code := RunCapture(SysTool('robocopy.exe'), '"' + ExpandConstant('{app}') + '" "' + RollbackDir + '" /MIR /R:2 /W:1 /NP /NFL /NDL /NJH /NJS', Text);
      if (Code < 0) or (Code >= 8) then
      begin
        StartServiceCmd('{#ServiceName}', Output);
        Result := 'Could not keep a rollback copy of the current version (robocopy exit ' + IntToStr(Code) + '). Nothing was changed and the service was restarted.';
        Exit;
      end;
      RollbackReady := True;
    end
    else
      Log('Existing service found without ' + AgentPath + '; no rollback copy is possible.');
  end;
end;

{ ---------- after files are copied ---------- }

procedure Fail(const Msg: String);
begin
  InstallFailed := True;
  if FailureMessage = '' then
    FailureMessage := Msg;
  Log('FAILED: ' + Msg);
end;

{ SYSTEM and Administrators full control, nobody else. Runs before the configuration is
  written so the token never lands in a world-readable folder. }
function SecureDataDirectory: Boolean;
var
  Output: String;
  Code: Integer;
begin
  Code := RunCapture(SysTool('icacls.exe'), '"' + DataDir + '" /inheritance:r /grant:r "*S-1-5-18:(OI)(CI)F" "*S-1-5-32-544:(OI)(CI)F" /Q', Output);
  Result := Code = 0;
  if not Result then
    Fail('Could not restrict access to ' + DataDir + ':' + #13#10 + Shorten(Output, 800));
end;

{ Windows materializes a service SID only once the service is registered, so this must run
  after RegisterService; icacls fails with 1332 (no mapping) before that. }
function GrantServiceAccess: Boolean;
var
  Output: String;
  Code: Integer;
begin
  Code := RunCapture(SysTool('icacls.exe'), '"' + DataDir + '" /grant "*{#ServiceSid}:(OI)(CI)M" /Q', Output);
  Result := Code = 0;
  if not Result then
  begin
    Fail('Could not grant the service access to ' + DataDir + ':' + #13#10 + Shorten(Output, 800));
    Exit;
  end;
  Code := RunCapture(SysTool('icacls.exe'), '"' + ExpandConstant('{app}') + '" /grant "*{#ServiceSid}:(OI)(CI)RX" /Q', Output);
  Result := Code = 0;
  if not Result then
    Fail('Could not grant the service access to ' + ExpandConstant('{app}') + ':' + #13#10 + Shorten(Output, 800));
end;

function ApplyConfiguration: Boolean;
var
  Action, Staged, ResultFile, Params, Output: String;
  ResultLines: TArrayOfString;
  Code, I: Integer;
begin
  Result := False;
  Action := ConfigAction;
  Log('Configuration action: ' + Action);

  if DirExists(LegacyDataDir) and (not ExistingConfig) then
  begin
    SetStatus('Copying version 1.x configuration and database...');
    if RunAgent('migrate-legacy', Output) <> 0 then
    begin
      Fail('Copying the version 1.x data failed:' + #13#10 + Shorten(Output, 1500));
      Exit;
    end;
  end;

  if (Action = 'wizard') or (Action = 'file') then
  begin
    SetStatus('Saving the branch configuration...');
    Staged := DataDir + '\config.staged.json';
    ResultFile := ExpandConstant('{tmp}\install-config-result.txt');
    if Action = 'file' then
    begin
      if not CopyFile(ConfigFileParam, Staged, False) then
      begin
        Fail('Could not read ' + ConfigFileParam);
        Exit;
      end;
    end
    else if not WriteStagedConfig(Staged) then
    begin
      Fail('Could not write the staged configuration file.');
      Exit;
    end;
    Params := 'install-config --source "' + Staged + '" --result-file "' + ResultFile + '"';
    if ExistingConfig or LegacyConfig then
      Params := Params + ' --replace';
    Code := RunAgent(Params, Output);
    DeleteFile(Staged);
    if Code <> 0 then
    begin
      if LoadStringsFromFile(ResultFile, ResultLines) and (GetArrayLength(ResultLines) > 1) then
      begin
        Output := '';
        for I := 1 to GetArrayLength(ResultLines) - 1 do
          Output := Output + ResultLines[I] + #13#10;
      end;
      Fail('The configuration was rejected:' + #13#10 + Shorten(Output, 1500));
      Exit;
    end;
  end
  else
  begin
    if ConfigFileParam <> '' then
      Warnings := Warnings + 'The file given with /CONFIGFILE was NOT used because a configuration already exists. Add /REPLACECONFIG to replace it.' + #13#10;
    { Validates the kept configuration and encrypts a plaintext token if one is found. }
    SetStatus('Checking the existing configuration...');
    if RunAgent('protect-config', Output) <> 0 then
    begin
      Fail('The existing configuration is not valid for this version:' + #13#10 + Shorten(Output, 1500) + #13#10#13#10 +
        'Run Setup again and choose "Replace it with new settings".');
      Exit;
    end;
  end;
  Result := True;
end;

procedure RunDiagnostics;
var
  Output: String;
begin
  SetStatus('Checking the API token and the fingerprint device (this can take a minute)...');
  if RunAgent('diagnose', Output) <> 0 then
    Warnings := Warnings + 'Connectivity check reported a problem. The service keeps retrying, and no attendance data is lost while it does:' + #13#10 + Shorten(Output, 1200) + #13#10;
end;

function RegisterService: Boolean;
var
  Output: String;
begin
  Result := False;
  if not ServiceExists('{#ServiceName}') then
  begin
    SetStatus('Registering the Windows service...');
    if RunCapture(ExpandConstant('{app}\{#WrapperExe}'), 'install', Output) <> 0 then
    begin
      Fail('Registering the service failed:' + #13#10 + Shorten(Output, 1500));
      Exit;
    end;
  end;
  { Re-applied on every install so updates converge on the same service settings. }
  RunCapture(SysTool('sc.exe'), 'config {#ServiceName} start= delayed-auto', Output);
  RunCapture(SysTool('sc.exe'), 'failure {#ServiceName} reset= 86400 actions= restart/60000/restart/60000/restart/300000', Output);
  RunCapture(SysTool('sc.exe'), 'failureflag {#ServiceName} 1', Output);
  Result := True;
end;

function StartAndVerify: Boolean;
var
  Output: String;
begin
  SetStatus('Starting the service and waiting for the agent to report that it is running...');
  Result := False;
  if not StartServiceCmd('{#ServiceName}', Output) then
  begin
    Fail('The service could not be started:' + #13#10 + Shorten(Output, 1200));
    Exit;
  end;
  if not WaitForAgentRunning(120, Output) then
  begin
    Fail('The service started but the agent did not reach the running state. Last status:' + #13#10 + Shorten(Output, 1500) + #13#10#13#10 +
      'Logs: ' + DataDir + '\logs\agent.log and ' + DataDir + '\logs\service\');
    Exit;
  end;
  Warnings := Warnings + 'Service status: ' + HealthSummary + #13#10;
  Result := True;
end;

procedure RollbackToPrevious;
var
  Output: String;
  Code: Integer;
begin
  SetStatus('Restoring the previous version ' + PreviousVersion + '...');
  StopServiceAndWait('{#ServiceName}', 300);
  Code := RunCapture(SysTool('robocopy.exe'), '"' + RollbackDir + '" "' + ExpandConstant('{app}') + '" /MIR /R:2 /W:1 /NP /NFL /NDL /NJH /NJS', Output);
  if (Code < 0) or (Code >= 8) then
  begin
    FailureMessage := FailureMessage + #13#10#13#10 + 'Restoring the previous version also failed (robocopy exit ' + IntToStr(Code) + '). Run "' + ExpandConstant('{app}') + '\deploy\rollback.ps1" as administrator.';
    Exit;
  end;
  RolledBack := True;
  if StartServiceCmd('{#ServiceName}', Output) and WaitForAgentRunning(120, Output) then
    FailureMessage := FailureMessage + #13#10#13#10 + 'The previous version ' + PreviousVersion + ' was restored and is running again.'
  else
    FailureMessage := FailureMessage + #13#10#13#10 + 'The previous version ' + PreviousVersion + ' was restored, but its service is not running. Check the logs in ' + DataDir + '\logs.';
end;

procedure PostInstall;
begin
  if not SecureDataDirectory then Exit;
  if not ApplyConfiguration then Exit;
  RunDiagnostics;
  if not RegisterService then Exit;
  if not GrantServiceAccess then Exit;
  StartAndVerify;
end;

procedure CurStepChanged(CurStep: TSetupStep);
begin
  if CurStep <> ssPostInstall then
    Exit;
  try
    PostInstall;
  except
    Fail('Unexpected setup error: ' + GetExceptionMessage);
  end;
  if InstallFailed and RollbackReady then
    RollbackToPrevious;
  if InstallFailed then
    SuppressibleMsgBox(FailureMessage, mbCriticalError, MB_OK, IDOK)
  else if Warnings <> '' then
    Log('Completed with notes: ' + Warnings);
end;

procedure CurPageChanged(CurPageID: Integer);
begin
  if CurPageID <> wpFinished then
    Exit;
  if InstallFailed then
  begin
    WizardForm.FinishedHeadingLabel.Caption := 'Setup did not complete';
    WizardForm.FinishedLabel.Caption := Shorten(FailureMessage, 900) + #13#10#13#10 + 'Setup log: ' + ExpandConstant('{log}');
  end
  else
    WizardForm.FinishedLabel.Caption := 'The {#AppName} is installed and running.' + #13#10#13#10 + Shorten(Warnings, 900) + #13#10 +
      'Data and logs: ' + DataDir;
end;

function GetCustomSetupExitCode: Integer;
begin
  Result := 0;
  if RolledBack then
    Result := EXIT_ROLLED_BACK
  else if InstallFailed then
    Result := EXIT_START_FAILED;
end;

{ ---------- uninstall ---------- }

procedure CurUninstallStepChanged(CurUninstallStep: TUninstallStep);
var
  Output: String;
  Waited: Integer;
begin
  if CurUninstallStep = usUninstall then
  begin
    if ServiceExists('{#ServiceName}') then
    begin
      if not StopServiceAndWait('{#ServiceName}', 300) then
        Log('Service did not stop in time; removing it anyway');
      if RunCapture(ExpandConstant('{app}\{#WrapperExe}'), 'uninstall', Output) <> 0 then
        RunCapture(SysTool('sc.exe'), 'delete {#ServiceName}', Output);
      Waited := 0;
      while ServiceExists('{#ServiceName}') and (Waited < 30) do
      begin
        Sleep(1000);
        Waited := Waited + 1;
      end;
    end;
  end
  else if CurUninstallStep = usPostUninstall then
    SuppressibleMsgBox('The service and program files were removed.' + #13#10#13#10 +
      'The configuration, attendance database, pending records, backups, and logs were kept in:' + #13#10 + DataDir + #13#10#13#10 +
      'Reinstalling uses them automatically. Delete that folder manually only if this PC will never collect attendance again.',
      mbInformation, MB_OK, IDOK);
end;
