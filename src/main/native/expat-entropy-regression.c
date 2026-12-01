#define _POSIX_C_SOURCE 200809L
#include <stdbool.h>
#include <stddef.h>
#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

/* Exercise the real pinned upstream function with deterministic device faults.
 * This tests complete reads, not the statistical quality of kernel randomness. */
static const int *events;
static size_t event_count, next_event, written;
static unsigned reads, closes;
static bool open_fails;
static unsigned char *destination;
static const size_t requested = 16;

static void require(bool value) {
    if (!value) {
        fputs("expat_entropy_regression_failed\n", stderr);
        exit(1);
    }
}

static int fixture_open(const char *name, int flags, ...) {
    require(strcmp(name, "/dev/urandom") == 0);
    require(flags == (O_RDONLY | O_CLOEXEC));
    if (open_fails) { errno = EACCES; return -1; }
    return 7;
}

static ssize_t fixture_read(int fd, void *target, size_t count) {
    require(fd == 7 && next_event < event_count);
    require(target == destination + written && count == requested - written);
    ++reads;
    int step = events[next_event++];
    if (step == -2) { errno = EINTR; return -1; }
    if (step == -3) { errno = EIO; return -1; }
    require(step >= 0 && (size_t)step <= count);
    for (int i = 0; i < step; ++i)
        ((unsigned char *)target)[i] = (unsigned char)(0x80 + written + (size_t)i);
    written += (size_t)step;
    return step;
}

static int fixture_close(int fd) {
    require(fd == 7);
    ++closes;
    return 0;
}

#define open fixture_open
#define read fixture_read
#define close fixture_close
#include "random_dev_urandom.c"
#undef close
#undef read
#undef open

static void scenario(const int *sequence, size_t length, bool fail_open,
        bool expected, size_t bytes, unsigned calls) {
    unsigned char guarded[18];
    memset(guarded, 0x5a, sizeof guarded);
    guarded[0] = guarded[17] = 0xa5;
    events = sequence; event_count = length; next_event = written = 0;
    reads = closes = 0; open_fails = fail_open; destination = guarded + 1;
    require(writeRandomBytes_dev_urandom(destination, requested) == expected);
    require(written == bytes && reads == calls && closes == (fail_open ? 0U : 1U));
    require(guarded[0] == 0xa5 && guarded[17] == 0xa5);
    for (size_t i = 0; i < requested; ++i)
        require(destination[i] == (i < written ? (unsigned char)(0x80 + i) : 0x5a));
}

int main(int argc, char **argv) {
    const int partial[] = {3, 5, 8};
    if (argc == 2 && strcmp(argv[1], "--negative") == 0) {
        scenario(partial, 3, false, false, 3, 1);
        puts("{\"unpatchedShortReadFailureObserved\":true,\"bytes\":16,\"bytesRead\":3,\"readCalls\":1}");
        return 0;
    }
    require(argc == 1);
    const int full[] = {16};
    const int interrupted[] = {-2, 4, -2, 12};
    const int ended[] = {5, 0};
    const int failed[] = {4, -3};
    scenario(full, 1, false, true, 16, 1);
    scenario(partial, 3, false, true, 16, 3);
    scenario(interrupted, 4, false, true, 16, 4);
    scenario(ended, 2, false, false, 5, 2);
    scenario(failed, 2, false, false, 4, 2);
    scenario(full, 1, true, false, 0, 0);
    puts("{\"expatEntropyShortReadRegression\":true,\"cases\":6,\"bytes\":16,\"shortReadsCompleted\":true,\"interruptionsRetried\":true,\"eofAndErrorsFailClosed\":true,\"descriptorAlwaysClosed\":true}");
    return 0;
}
