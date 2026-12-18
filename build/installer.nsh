; GewuDB NSIS 安装器自定义脚本（electron-builder 自动加载 build/installer.nsh）
;
; 1. 默认安装目录放在非 C 盘（优先 D 盘，其次 E/F... 固定磁盘），目录形如 D:\GewuDB；
;    用户仍可在「选择安装位置」页修改，修改后的目录若未包含 GewuDB 子目录，
;    electron-builder 的 instFilesPre 会自动追加 GewuDB。
; 2. 安装向导新增「选择附加任务」页：桌面快捷方式复选框，默认勾选；取消勾选则安装后删除快捷方式。
; 3. 卸载向导首页新增「删除应用数据」复选框，默认勾选；勾选时删除应用数据（含自定义数据目录），
;    取消勾选则保留数据；覆盖升级（--updated）时绝不删除数据。
; 4. 兼容从旧绿色版（免安装版）升级：
;    旧绿色版把数据写在程序目录旁的 data\ 下，自定义数据目录指针在 userdata\gewudb-paths.json。
;    如果安装包就放在旧绿色版目录里（手动下载到同一文件夹，或旧版应用内更新把安装包替换到了那里），
;    安装时自动把旧数据复制到 NSIS 安装版的标准数据目录 %APPDATA%\GewuDB\gewudb，
;    把自定义目录指针复制到 %APPDATA%\GewuDB\gewudb-paths.json；已有数据时绝不覆盖。
;    安装包在别处（如「下载」目录）而旧绿色版数据在别的文件夹时无法自动发现，
;    需要按使用说明手动把旧 data 目录内容复制到标准数据目录，或在「选项 → 存储」里改过去。
; 5. 安装/卸载前若 GewuDB 正在运行，先提示并关闭它（先正常关闭，关不掉再强制结束进程树），
;    确认进程退出后才继续，避免卸载后软件仍在内存中运行、文件与数据删不干净。
;    electron-builder 默认的检测在 per-user 模式下按用户名过滤 tasklist，且交互式卸载要到
;    卸载执行阶段才检测；这里改用 nsProcess 按进程名检测，并在卸载一开始就执行。
; 6. 「仅为我安装」时若用户把目录改到 Program Files 等受保护目录，进程未提权、无写权限，
;    原来要到解压阶段才报 NSIS「不能打开要写入的文件」。这里在附加任务页离开时（交互式）
;    和 customInit（静默）提前用探针文件检测 INSTDIR 可写性，不可写就友好拦截/明确失败；
;    管理员进程（含「为所有用户安装」提权的内层实例、应用内更新提权启动）直接放行。

!include "LogicLib.nsh"

!ifndef BUILD_UNINSTALLER
; 桌面快捷方式复选框状态：1=创建（默认），0=不创建
Var gewudbCreateDesktopShortcut
; 交互式全新安装时是否写入了临时的默认目录注册表提示
Var gewudbTempReg

; 自定义页面控件句柄
Var GewuDBOptionsPage
Var GewuDBDesktopCheckbox

; MUI 自带的 .onUserAbort 会调用这里指定的函数（见下方 customHeader 里的实现）
!define MUI_CUSTOMFUNCTION_ABORT "GewuDBCleanupOnAbort"

; 在 D、E、F... 中找第一个固定磁盘，返回 "<盘符>:\GewuDB"；找不到返回 ""
Function GewuDBPickDefaultDir
  Push $0
  Push $1
  Push $2
  Push $3
  Push $4
  StrCpy $1 "DEFGHIJKLMNOPQRSTUVWXYZ"
  StrCpy $2 0
  StrCpy $3 ""
  gw_pick_loop:
    StrCpy $0 $1 1 $2
    StrCmp $0 "" gw_pick_done
    System::Call 'kernel32::GetDriveType(t "$0:\") i .r4'
    StrCmp $4 "3" gw_pick_found
    IntOp $2 $2 + 1
    Goto gw_pick_loop
  gw_pick_found:
    StrCpy $3 "$0:\GewuDB"
  gw_pick_done:
    StrCpy $0 $3
    Pop $4
    Pop $3
    Pop $2
    Pop $1
    Exch $0
FunctionEnd

!endif

; 用户取消安装时清理临时写入的默认目录注册表值（全新安装才会写入）
; 放在 customHeader 里展开：此时 multiUser.nsh 与 UAC.nsh 已包含，宏/定义均可用
!macro customHeader
  !ifndef BUILD_UNINSTALLER
  Function GewuDBCleanupOnAbort
    ${if} $gewudbTempReg == "1"
      DeleteRegValue HKCU "${INSTALL_REGISTRY_KEY}" InstallLocation
      DeleteRegValue HKCU "${INSTALL_REGISTRY_KEY}" GewuDBDefaultHint
    ${endIf}
    ; 选择「为所有用户安装」后提权的内层实例：清理写入 HKLM 的临时默认目录
    ${if} ${UAC_IsInnerInstance}
    ${andIf} ${UAC_IsAdmin}
      ReadRegStr $R0 HKCU "${INSTALL_REGISTRY_KEY}" GewuDBDefaultHint
      ${if} $R0 == "1"
        DeleteRegValue HKLM "${INSTALL_REGISTRY_KEY}" InstallLocation
        DeleteRegValue HKCU "${INSTALL_REGISTRY_KEY}" InstallLocation
        DeleteRegValue HKCU "${INSTALL_REGISTRY_KEY}" GewuDBDefaultHint
      ${endIf}
    ${endIf}
  FunctionEnd
; 检测 $INSTDIR 是否可写：必须放在 customHeader 里展开——installer.nsh 顶层被
; electron-builder 包含在 multiUser.nsh/UAC.nsh 之前，此时 ${UAC_IsAdmin} 等宏未定义，
; 写在顶层会报 macro "_If" requires 4 parameter(s)。
; 检测 $INSTDIR 是否可写，返回 "1"=可写 / "0"=不可写。
; 管理员进程直接放行（含「为所有用户安装」提权的内层实例、应用内更新提权启动的安装包）。
; 非管理员用探针文件实测：INSTDIR 已存在就在其中建探针；尚不存在则向上找最近的已存在
; 祖先目录建探针（祖先可写时安装阶段建 INSTDIR 一般也能成功），探针用完即删。
Function GewuDBInstDirWritable
  Push $0
  Push $1
  Push $2
  StrCpy $2 "0"
  ${if} ${UAC_IsAdmin}
    StrCpy $2 "1"
    Goto gw_writable_done
  ${endIf}
  StrCpy $0 $INSTDIR
  gw_writable_loop:
    ${if} ${FileExists} "$0\*.*"
      ClearErrors
      FileOpen $1 "$0\.gewudb-write-probe" w
      ${ifNot} ${Errors}
        FileWrite $1 "x"
        FileClose $1
        Delete "$0\.gewudb-write-probe"
        StrCpy $2 "1"
      ${endIf}
      Goto gw_writable_done
    ${endIf}
    ${StdUtils.GetParentPath} $1 $0
    ${if} $1 == ""
    ${orIf} $1 == $0
      Goto gw_writable_done
    ${endIf}
    StrCpy $0 $1
    Goto gw_writable_loop
  gw_writable_done:
  StrCpy $0 $2
  Pop $2
  Pop $1
  Exch $0
FunctionEnd
  !endif
!macroend

!macro customInit
  StrCpy $gewudbCreateDesktopShortcut "1"
  StrCpy $gewudbTempReg "0"

  ; 仅全新安装（HKLM/HKCU 均无旧安装记录）且未通过 /D= 指定目录时，把默认安装目录放到非 C 盘。
  ; 注意不能用 $hasPerUserInstallation/$hasPerMachineInstallation 判断：initMultiUser 会把
  ; 命令行 /currentuser、/allusers 也当成「已有安装」置 1，导致静默安装时拿不到非 C 盘默认目录。
  ${StdUtils.GetParameter} $R0 "D" ""
  ${if} ${UAC_IsInnerInstance}
  ${andIf} ${UAC_IsAdmin}
    ; 选择「为所有用户安装」时，UAC 提权后的内层实例（管理员）在这里把同样的默认目录写入 HKLM，
    ; 这样安装模式页跳过时 setInstallModePerAllUsers 也会采用非 C 盘目录。
    ReadRegStr $R2 HKCU "${INSTALL_REGISTRY_KEY}" GewuDBDefaultHint
    ${if} $R2 == "1"
      ReadRegStr $R3 HKLM "${INSTALL_REGISTRY_KEY}" InstallLocation
      ${if} $R3 == ""
        Call GewuDBPickDefaultDir
        Pop $R1
        ${if} $R1 != ""
          StrCpy $INSTDIR $R1
          WriteRegStr HKLM "${INSTALL_REGISTRY_KEY}" InstallLocation "$R1"
        ${endIf}
      ${endIf}
    ${endIf}
  ${else}
    ${if} $R0 == ""
      ReadRegStr $R2 HKCU "${INSTALL_REGISTRY_KEY}" InstallLocation
      ReadRegStr $R3 HKLM "${INSTALL_REGISTRY_KEY}" InstallLocation
      ${if} $R2 == ""
      ${andIf} $R3 == ""
        Call GewuDBPickDefaultDir
        Pop $R1
        ${if} $R1 != ""
          StrCpy $INSTDIR $R1
          ; 「安装模式」页离开时 electron-builder 会按注册表/默认目录重设 $INSTDIR，
          ; 这里先把默认目录写入 InstallLocation，让「仅为我安装」（含静默安装）沿用非 C 盘目录；
          ; 安装完成或用户取消时清除这个临时值。
          WriteRegStr HKCU "${INSTALL_REGISTRY_KEY}" InstallLocation "$R1"
          WriteRegStr HKCU "${INSTALL_REGISTRY_KEY}" GewuDBDefaultHint "1"
          StrCpy $gewudbTempReg "1"
        ${endIf}
      ${endIf}
    ${endIf}
  ${endIf}

  ; 静默安装提前拦截无写权限的安装目录（如 /S /D=C:\Program Files\GeWuDB 且未提权），
  ; 避免解压到一半才失败、留半成品。已有 per-machine 安装时安装段会自动提权，不在这里拦；
  ; 管理员进程（含应用内更新提权启动）由 GewuDBInstDirWritable 直接放行。
  ; 交互式安装此时用户还没选目录，改在附加任务页离开时检测（见 GewuDBOptionsPageLeave）。
  ${if} ${Silent}
  ${andIfNot} ${UAC_IsAdmin}
  ${andIf} $hasPerMachineInstallation != "1"
    Call GewuDBInstDirWritable
    Pop $R0
    ${if} $R0 != "1"
      DetailPrint "错误：安装目录 $INSTDIR 需要管理员权限，当前进程无写权限，安装已中止。请以管理员身份运行安装程序，或用 /D= 改选其他目录。"
      MessageBox MB_OK|MB_ICONSTOP "安装目录需要管理员权限，当前进程无写权限，安装已中止：$\r$\n$INSTDIR$\r$\n$\r$\n请以管理员身份运行安装程序，或改选其他目录。" /SD IDOK
      ${if} $gewudbTempReg == "1"
        DeleteRegValue HKCU "${INSTALL_REGISTRY_KEY}" InstallLocation
        DeleteRegValue HKCU "${INSTALL_REGISTRY_KEY}" GewuDBDefaultHint
      ${endIf}
      SetErrorLevel 5
      Quit
    ${endIf}
  ${endIf}
!macroend
!macro customPageAfterChangeDir
  !insertmacro MUI_PAGE_INIT
  !insertmacro MUI_SET GEWUDB_OPTIONS_PAGE ""

  PageEx custom
    PageCallbacks GewuDBOptionsPagePre_${MUI_UNIQUEID} GewuDBOptionsPageLeave_${MUI_UNIQUEID}
    Caption " "
  PageExEnd

  Function GewuDBOptionsPagePre_${MUI_UNIQUEID}
    ${if} ${isUpdated}
      Abort
    ${endif}
    !insertmacro MUI_HEADER_TEXT "选择附加任务" "选择安装程序在安装 GewuDB 时要执行的附加任务。"
    nsDialogs::Create 1018
    Pop $GewuDBOptionsPage
    ${if} $GewuDBOptionsPage == error
      Abort
    ${endif}
    ${NSD_CreateLabel} 0u 0u 100% 24u "选择安装程序在安装 GewuDB 时要执行的附加任务，然后单击“下一步”。"
    Pop $0
    ${NSD_CreateCheckbox} 0u 32u 100% 12u "创建桌面快捷方式(&D)"
    Pop $GewuDBDesktopCheckbox
    ${if} $gewudbCreateDesktopShortcut == "1"
      ${NSD_Check} $GewuDBDesktopCheckbox
    ${endif}
    nsDialogs::Show
  FunctionEnd

  Function GewuDBOptionsPageLeave_${MUI_UNIQUEID}
    ${NSD_GetState} $GewuDBDesktopCheckbox $0
    ${if} $0 == ${BST_CHECKED}
      StrCpy $gewudbCreateDesktopShortcut "1"
    ${else}
      StrCpy $gewudbCreateDesktopShortcut "0"
    ${endif}
    ; 「仅为我安装」选了 Program Files 等受保护目录时进程未提权、无写权限，
    ; 在这里友好拦截并停留在本页，让用户返回改目录，而不是解压时报 NSIS 原始错误。
    ; 管理员进程（为所有用户安装的提权内层实例）直接放行。
    Call GewuDBInstDirWritable
    Pop $0
    ${if} $0 != "1"
      MessageBox MB_OK|MB_ICONEXCLAMATION "所选安装目录需要管理员权限：$\r$\n$INSTDIR$\r$\n$\r$\n当前选择的是“仅为我安装”，无法写入该目录（如 Program Files）。请单击“上一步”改选其他目录；或取消安装后重新运行，并在安装模式页选择“为所有用户安装”。"
      Abort
    ${endif}
  FunctionEnd
!macroend

!macro customInstall
  ; customInstall 执行时 per-machine 安装可能已切到 all 上下文，这里固定取当前用户的 %APPDATA%
  SetShellVarContext current

  ${ifNot} ${FileExists} "$APPDATA\GewuDB\gewudb-paths.json"
    ${if} ${FileExists} "$EXEDIR\userdata\gewudb-paths.json"
      ; 旧绿色版用户改过数据目录：沿用它的指针
      CreateDirectory "$APPDATA\GewuDB"
      CopyFiles /SILENT "$EXEDIR\userdata\gewudb-paths.json" "$APPDATA\GewuDB\gewudb-paths.json"
    ${elseIf} ${FileExists} "$EXEDIR\data\config\connections.json"
    ${orIf} ${FileExists} "$EXEDIR\data\config\settings.json"
      ${ifNot} ${FileExists} "$APPDATA\GewuDB\gewudb\config\connections.json"
        CreateDirectory "$APPDATA\GewuDB\gewudb"
        DetailPrint "Migrating data from the previous portable edition..."
        nsExec::ExecToLog '"$SYSDIR\xcopy.exe" /E /I /Y /Q /H "$EXEDIR\data" "$APPDATA\GewuDB\gewudb"'
        Pop $0
      ${endIf}
    ${endIf}
  ${endIf}

  ; 取消勾选「创建桌面快捷方式」：删掉刚创建/保留的桌面快捷方式
  ${if} $gewudbCreateDesktopShortcut != "1"
    ${if} ${FileExists} "$newDesktopLink"
      WinShell::UninstShortcut "$newDesktopLink"
      Delete "$newDesktopLink"
      System::Call 'shell32::SHChangeNotify(i, i, i, i) v (0x08000000, 0, 0, 0)'
    ${endIf}
  ${endIf}

  ; 清理全新安装时写入的临时默认目录注册表提示（此时安装信息已由 registryAddInstallInfo 写入正式路径）
  ; 仅为我安装：正式 InstallLocation 已覆盖临时值，只需删掉提示值；
  ; 为所有用户安装：正式信息写在 HKLM，HKCU 里的临时 InstallLocation 与提示值一并删除。
  DeleteRegValue HKCU "${INSTALL_REGISTRY_KEY}" GewuDBDefaultHint
  ${if} $installMode == "all"
    DeleteRegValue HKCU "${INSTALL_REGISTRY_KEY}" InstallLocation
  ${endIf}
  StrCpy $gewudbTempReg "0"
!macroend

; 替换 electron-builder 默认的「应用运行中」检测（安装与卸载都会调用）。
; 默认实现 per-user 模式下用 tasklist 按用户名过滤，可能漏检；这里用 nsProcess
; 按进程名检测（不分用户），先 taskkill 正常关闭（给应用保存数据的机会），
; 约 3 秒仍未退出则强制结束进程树，确认退出后才返回；实在关不掉时让用户重试或取消。
; 覆盖升级（--updated）时不弹窗，直接关闭。
!macro customCheckAppRunning
  ${nsProcess::FindProcess} "${APP_EXECUTABLE_FILENAME}" $R0
  ${if} $R0 == 0
    ${ifNot} ${isUpdated}
      MessageBox MB_OKCANCEL|MB_ICONEXCLAMATION "检测到 GewuDB 正在运行。$\r$\n$\r$\n单击“确定”将先关闭 GewuDB，然后继续；单击“取消”将退出。" /SD IDOK IDOK +2
      Quit
    ${endIf}
    DetailPrint `Closing running "${PRODUCT_NAME}"...`
    nsExec::Exec 'taskkill /im "${APP_EXECUTABLE_FILENAME}" /t'
    Pop $0
    Sleep 1000
    StrCpy $R1 0
    ${Do}
      ${nsProcess::FindProcess} "${APP_EXECUTABLE_FILENAME}" $R0
      ${if} $R0 != 0
        ${ExitDo}
      ${endIf}
      IntOp $R1 $R1 + 1
      ${if} $R1 == 3
        nsExec::Exec 'taskkill /f /im "${APP_EXECUTABLE_FILENAME}" /t'
        Pop $0
      ${endIf}
      ${if} $R1 > 10
        MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "无法关闭 GewuDB，它可能正以管理员权限运行。$\r$\n$\r$\n请手动关闭 GewuDB 后单击“重试”，或单击“取消”退出。" /SD IDCANCEL IDRETRY +2
        Quit
        StrCpy $R1 0
      ${endIf}
      Sleep 1000
    ${Loop}
  ${endIf}
!macroend

!macro customUnInit
  ; 卸载数据复选框默认勾选；静默卸载无界面时也沿用默认值
  StrCpy $gewudbDeleteUserData "1"
  ; 交互式卸载默认要到执行阶段才检测运行中的 GewuDB，这里提前到卸载一开始：
  ; 若 GewuDB 在运行，先提示并关闭（见 customCheckAppRunning），用户取消则直接退出、
  ; 不动任何文件。静默卸载已在 un.onInit 检测过，这里重复检测无副作用。
  Call un.checkAppRunning
!macroend

; 替换卸载欢迎页：显示「删除应用数据」复选框（默认勾选）
!macro customUnWelcomePage
  !insertmacro MUI_UNPAGE_INIT
  !insertmacro MUI_SET GEWUDB_UNWELCOME_PAGE ""

  UninstPage custom un.GewuDBUnWelcomePagePre_${MUI_UNIQUEID} un.GewuDBUnWelcomePageLeave_${MUI_UNIQUEID}

  Function un.GewuDBUnWelcomePagePre_${MUI_UNIQUEID}
    !insertmacro MUI_HEADER_TEXT "卸载 GewuDB" "选择卸载 GewuDB 时要执行的操作。"
    nsDialogs::Create 1018
    Pop $GewuDBUnWelcomePage
    ${if} $GewuDBUnWelcomePage == error
      Abort
    ${endif}
    ${NSD_CreateLabel} 0u 0u 100% 28u "将从您的计算机中卸载 GewuDB。$\r$\n$\r$\n请选择卸载时要执行的操作："
    Pop $0
    ${NSD_CreateCheckbox} 0u 36u 100% 12u "删除应用数据（数据库连接、已保存查询、设置、日志与备份）(&D)"
    Pop $GewuDBDeleteCheckbox
    ${if} $gewudbDeleteUserData == "1"
      ${NSD_Check} $GewuDBDeleteCheckbox
    ${endif}
    ${NSD_CreateLabel} 12u 54u 94% 34u "勾选后，将同时删除本机的全部应用数据（包括自定义数据目录中的连接、查询、设置、日志与备份），删除后无法恢复。$\r$\n取消勾选则保留这些数据，重新安装后可继续使用。"
    Pop $0
    nsDialogs::Show
  FunctionEnd

  Function un.GewuDBUnWelcomePageLeave_${MUI_UNIQUEID}
    ${NSD_GetState} $GewuDBDeleteCheckbox $0
    ${if} $0 == ${BST_CHECKED}
      StrCpy $gewudbDeleteUserData "1"
    ${else}
      StrCpy $gewudbDeleteUserData "0"
    ${endif}
  FunctionEnd
!macroend

!ifdef BUILD_UNINSTALLER
; 卸载时是否删除应用数据：1=删除（默认），0=保留
Var gewudbDeleteUserData
; 自定义页面控件句柄
Var GewuDBUnWelcomePage
Var GewuDBDeleteCheckbox

; 读取 %APPDATA%\GewuDB\gewudb-paths.json 中的自定义数据根目录，只删除其中已知的数据子目录。
; 只删 config/queries/logs/backups/sql/temp 这些应用自己的目录，再尝试移除空根目录，
; 不会递归删除根目录里的其他文件；解析失败、非绝对路径、盘符根目录或没有 config 目录时跳过。
Function un.GewuDBDeleteCustomDataRoot
  Push $R0
  Push $R1
  Push $R2
  Push $R3
  Push $R4
  Push $R5
  Push $R6
  Push $R7
  Push $R8
  Push $R9

  StrCpy $R8 "$\""
  StrCpy $R9 "\"
  StrCpy $R0 "$APPDATA\GewuDB\gewudb-paths.json"
  ${IfNot} ${FileExists} "$R0"
    Goto gw_done
  ${EndIf}

  StrCpy $R1 ""
  FileOpen $R2 "$R0" r
  ${If} $R2 == ""
    Goto gw_done
  ${EndIf}

  gw_read_line:
    FileRead $R2 $R3
    ${If} $R3 == ""
      Goto gw_read_done
    ${EndIf}
    StrCpy $R4 0
    StrLen $R5 $R3
  gw_find_colon:
    ${If} $R4 < $R5
      StrCpy $R6 $R3 1 $R4
      ${If} $R6 == ":"
        Goto gw_found_colon
      ${EndIf}
      IntOp $R4 $R4 + 1
      Goto gw_find_colon
    ${EndIf}
    Goto gw_read_line
  gw_found_colon:
    IntOp $R4 $R4 + 1
  gw_skip_ws:
    ${If} $R4 < $R5
      StrCpy $R6 $R3 1 $R4
      ${If} $R6 == " "
        IntOp $R4 $R4 + 1
        Goto gw_skip_ws
      ${EndIf}
      ${If} $R6 == $R8
        Goto gw_found_open_quote
      ${EndIf}
    ${EndIf}
    Goto gw_read_line
  gw_found_open_quote:
    IntOp $R4 $R4 + 1
    StrCpy $R6 $R4
  gw_find_close_quote:
    ${If} $R6 < $R5
      StrCpy $R7 $R3 1 $R6
      ${If} $R7 == $R8
        Goto gw_got_raw
      ${EndIf}
      IntOp $R6 $R6 + 1
      Goto gw_find_close_quote
    ${EndIf}
    Goto gw_read_line
  gw_got_raw:
    IntOp $R7 $R6 - $R4
    StrCpy $R1 $R3 $R7 $R4
  gw_read_done:
  FileClose $R2

  ; JSON 里的 "\\" 反转义成 "\"
  StrCpy $R2 ""
  StrCpy $R3 0
  StrLen $R4 $R1
  gw_unescape_loop:
    ${If} $R3 < $R4
      StrCpy $R5 $R1 1 $R3
      ${If} $R5 == $R9
        IntOp $R6 $R3 + 1
        ${If} $R6 < $R4
          StrCpy $R7 $R1 1 $R6
          ${If} $R7 == $R9
            StrCpy $R2 "$R2$R9"
            IntOp $R3 $R3 + 2
            Goto gw_unescape_loop
          ${EndIf}
        ${EndIf}
      ${EndIf}
      StrCpy $R2 "$R2$R5"
      IntOp $R3 $R3 + 1
      Goto gw_unescape_loop
    ${EndIf}

  StrCpy $R0 $R2
  ${If} $R0 == ""
    Goto gw_done
  ${EndIf}
  StrLen $R4 $R0
  ${If} $R4 < 4
    Goto gw_done
  ${EndIf}
  StrCpy $R5 $R0 1 1
  ${If} $R5 != ":"
    Goto gw_done
  ${EndIf}
  StrCpy $R5 $R0 1 2
  ${If} $R5 != $R9
    Goto gw_done
  ${EndIf}

  ; 去掉末尾反斜杠
  StrCpy $R5 $R0 1 -1
  ${If} $R5 == $R9
    ${If} $R4 > 4
      StrCpy $R0 $R0 -1
    ${EndIf}
  ${EndIf}

  ${IfNot} ${FileExists} "$R0\config\*.*"
    Goto gw_done
  ${EndIf}

  RMDir /r "$R0\config"
  RMDir /r "$R0\queries"
  RMDir /r "$R0\logs"
  RMDir /r "$R0\backups"
  RMDir /r "$R0\sql"
  RMDir /r "$R0\temp"
  RMDir "$R0"

  gw_done:
  Pop $R9
  Pop $R8
  Pop $R7
  Pop $R6
  Pop $R5
  Pop $R4
  Pop $R3
  Pop $R2
  Pop $R1
  Pop $R0
FunctionEnd
!endif

!macro customUnInstall
  ${ifNot} ${isUpdated}
    ; 界面复选框（默认勾选）或 --delete-app-data 参数都视为要删除数据
    StrCpy $0 "0"
    ${if} $gewudbDeleteUserData == "1"
      StrCpy $0 "1"
    ${else}
      ${if} ${isDeleteAppData}
        StrCpy $0 "1"
      ${endIf}
    ${endIf}

    ${if} $0 == "1"
      ; electron 的数据都在当前用户的 %APPDATA%，per-machine 卸载时临时切回 current 上下文
      ${if} $installMode == "all"
        SetShellVarContext current
      ${endIf}

      ; 先按指针清理用户自定义数据根目录（只删已知数据子目录），再删标准用户数据目录
      Call un.GewuDBDeleteCustomDataRoot
      RMDir /r "$APPDATA\GewuDB"
      RMDir /r "$APPDATA\gewudb"

      ${if} $installMode == "all"
        SetShellVarContext all
      ${endIf}
    ${endIf}
  ${endIf}

  ; 卸载器的当前目录可能仍在 $INSTDIR，先切到临时目录再移除残留的空安装目录
  SetOutPath "$TEMP"
  RMDir /r "$INSTDIR"
!macroend
