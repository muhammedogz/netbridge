/* Has the agent hold the list of libraries for longer, so that a fork comes just then. */
#define _GNU_SOURCE
#include <link.h>
#include <unistd.h>
struct slowly {
  int (*what)(struct dl_phdr_info *, size_t, void *);
  void *of;
};
static int slowly(struct dl_phdr_info *info, size_t size, void *of) {
  struct slowly *slow = of;
  usleep(500);
  return slow->what(info, size, slow->of);
}
static int iterate_slowly(int (*what)(struct dl_phdr_info *, size_t, void *), void *of) {
  struct slowly slow = {what, of};
  return dl_iterate_phdr(slowly, &slow);
}
#define dl_iterate_phdr iterate_slowly
