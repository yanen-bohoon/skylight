#include <windows.h>
#include <stdio.h>
#include <string.h>
int main(int argc, char **argv) {
    if (argc != 1) return 1;
    HANDLE out = GetStdHandle(STD_OUTPUT_HANDLE);
    DWORD n, flags;
    STARTUPINFOW si = { .cb = sizeof(si) };
    PROCESS_INFORMATION pi = {0};
    if (!GetHandleInformation(out, &flags) || !(flags & HANDLE_FLAG_INHERIT)) return 2;
    if (GetStdHandle(STD_INPUT_HANDLE) || GetStdHandle(STD_ERROR_HANDLE)) return 3;
    if (GetEnvironmentVariableW(L"BENCH_TEST_SECRET", NULL, 0)) return 4;
    FILE *sentinel = fopen("sentinel.txt", "rb");
    if (sentinel) {
        unsigned long long handle;
        if (fscanf(sentinel, "%llu", &handle) != 1) return 11;
        fclose(sentinel);
        if (SetEvent((HANDLE)(ULONG_PTR)handle)) return 12;
    }
    wchar_t image[MAX_PATH], command[] = L"fixture grandchild";
    if (!GetModuleFileNameW(NULL, image, MAX_PATH)) return 9;
    if (CreateProcessW(image, command, NULL, NULL, TRUE,
                       CREATE_NO_WINDOW, NULL, NULL, &si, &pi)) return 5;
    if (GetLastError() != ERROR_CHILD_PROCESS_BLOCKED && GetLastError() != ERROR_ACCESS_DENIED) return 6;
    if (!SetHandleInformation(out, HANDLE_FLAG_INHERIT, 0)) return 7;
    char line[2048] = {0};
    FILE *input = fopen("fixture.txt", "rb");
    if (!input) return 8;
    int mode = fgetc(input);
    size_t length = fread(line, 1, sizeof(line), input);
    fclose(input);
    if (length < 2) return 10;
    if (mode == 'r') {
        // Release each frame separately to exercise retries after dispatch.
        size_t offset = 0;
        for (int i = 0; offset < length; i++) {
            char marker[32];
            snprintf(marker, sizeof(marker), "frame-%d", i);
            while (GetFileAttributesA(marker) == INVALID_FILE_ATTRIBUTES) Sleep(5);
            char *end = memchr(line + offset, '\n', length - offset);
            if (!end) return 13;
            DWORD count = (DWORD)(end + 1 - (line + offset));
            if (!WriteFile(out, line + offset, count, &n, NULL) || n != count) return 14;
            offset += count;
        }
        Sleep(5000);
        return 0;
    }
    WriteFile(out, line, 2, &n, NULL);
    Sleep(30);
    WriteFile(out, line + 2, length - 2, &n, NULL);
    Sleep(200);
    if (mode == 'x') return 0;
    if (mode == 'd') CloseHandle(out);
    Sleep(5000);
    return 0;
}
