#ifdef _WIN32
#ifndef UNICODE
#define UNICODE
#endif
#ifndef _UNICODE
#define _UNICODE
#endif
#include <windows.h>
#include <wchar.h>

int WINAPI wWinMain(HINSTANCE instance, HINSTANCE previous, PWSTR arguments, int show) {
  (void)instance; (void)previous; (void)show;
  wchar_t base[32768], node[32768], script[32768], command[32768];
  DWORD length = GetModuleFileNameW(NULL, base, 32768);
  if (!length || length >= 32768) return 1;
  wchar_t *slash = wcsrchr(base, L'\\');
  if (!slash) return 1;
  *slash = 0;
  if (swprintf(node, 32768, L"%ls\\..\\resources\\backend\\relayjs-node.exe", base) < 0 ||
      swprintf(script, 32768, L"%ls\\..\\resources\\backend\\launcher.mjs", base) < 0 ||
      swprintf(command, 32768, L"\"%ls\" \"%ls\" %ls", node, script, arguments) < 0) return 1;
  STARTUPINFOW startup = {0}; startup.cb = sizeof(startup);
  PROCESS_INFORMATION process = {0};
  if (!CreateProcessW(node, command, NULL, NULL, FALSE, CREATE_NO_WINDOW | CREATE_SUSPENDED, NULL, base, &startup, &process)) {
    MessageBoxW(NULL, L"RelayJS could not start its bundled runtime. Extract the complete application directory and try again.", L"RelayJS", MB_OK | MB_ICONERROR);
    return 1;
  }
  HANDLE job = CreateJobObjectW(NULL, NULL);
  JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits = {0};
  limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
  if (!job || !SetInformationJobObject(job, JobObjectExtendedLimitInformation, &limits, sizeof(limits)) ||
      !AssignProcessToJobObject(job, process.hProcess)) {
    TerminateProcess(process.hProcess, 1);
    if (job) CloseHandle(job);
    CloseHandle(process.hThread); CloseHandle(process.hProcess);
    return 1;
  }
  ResumeThread(process.hThread);
  WaitForSingleObject(process.hProcess, INFINITE);
  DWORD code = 1; GetExitCodeProcess(process.hProcess, &code);
  CloseHandle(process.hThread); CloseHandle(process.hProcess); CloseHandle(job);
  if (code && !wcsstr(arguments, L"--smoke-test")) MessageBoxW(NULL, L"RelayJS could not start. See desktop.log in %APPDATA%\\RelayJS for details.", L"RelayJS", MB_OK | MB_ICONERROR);
  return (int)code;
}
#else
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
#include <limits.h>
#ifdef __APPLE__
#include <mach-o/dyld.h>
#endif

int main(int argc, char **argv) {
  char executable[PATH_MAX], base[PATH_MAX], node[PATH_MAX], script[PATH_MAX];
#ifdef __APPLE__
  uint32_t size = sizeof(executable);
  if (_NSGetExecutablePath(executable, &size) != 0) return 1;
#else
  ssize_t length = readlink("/proc/self/exe", executable, sizeof(executable) - 1);
  if (length < 0) return 1;
  executable[length] = 0;
#endif
  if (!realpath(executable, base)) return 1;
  char *slash = strrchr(base, '/');
  if (!slash) return 1;
  *slash = 0;
#ifdef __APPLE__
  const char *relative = "../Resources/backend";
#else
  const char *relative = "../resources/backend";
#endif
  if (snprintf(node, sizeof(node), "%s/%s/relayjs-node", base, relative) >= (int)sizeof(node) ||
      snprintf(script, sizeof(script), "%s/%s/launcher.mjs", base, relative) >= (int)sizeof(script)) return 1;
  char **arguments = calloc((size_t)argc + 2, sizeof(char *));
  if (!arguments) return 1;
  arguments[0] = node; arguments[1] = script;
  for (int index = 1; index < argc; index++) arguments[index + 1] = argv[index];
  execv(node, arguments);
  perror("RelayJS runtime"); free(arguments); return 1;
}
#endif
