/* Has every so many calls to the system fail in the agent. */
#define _GNU_SOURCE
#include <errno.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <fcntl.h>
#include <poll.h>
#include <unistd.h>
static int fails(void) {
  static int count, every;
  if (!every) every = atoi(getenv("FAIL_EVERY"));
  if (__atomic_add_fetch(&count, 1, __ATOMIC_RELAXED) % every) return 0;
  errno = ENOMEM;
  return 1;
}
#define realloc(at, size) (fails() ? NULL : realloc(at, size))
#define calloc(count, size) (fails() ? NULL : calloc(count, size))
#undef strdup
#define strdup(text) (fails() ? NULL : strdup(text))
#undef strndup
#define strndup(text, size) (fails() ? NULL : strndup(text, size))
#define socket(...) (fails() ? -1 : socket(__VA_ARGS__))
#define connect(...) (fails() ? -1 : connect(__VA_ARGS__))
#define send(...) (fails() ? -1 : send(__VA_ARGS__))
#define recv(...) (fails() ? -1 : recv(__VA_ARGS__))
#define poll(...) (fails() ? -1 : poll(__VA_ARGS__))
#define fcntl(...) (fails() ? -1 : fcntl(__VA_ARGS__))
