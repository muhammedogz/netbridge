/* A library for cases.c that uses libcurl while it is loaded, and waits for a call that another thread makes. */
#include <stdio.h>
#include <time.h>
#include <unistd.h>

void *curl_easy_init(void);
int curl_easy_setopt(void *, int, ...);
void curl_easy_cleanup(void *);
extern volatile int begins, is_over;

__attribute__((constructor)) static void at_start(void) {
  begins = 1;
  for (int i = 0; i < 1500 && !is_over; i++) usleep(1000);
  printf("the other thread %s\n", is_over ? "went on" : "had to wait");
  struct timespec from, to;
  clock_gettime(CLOCK_MONOTONIC, &from);
  void *easy = curl_easy_init();
  curl_easy_setopt(easy, 41, 0L);
  clock_gettime(CLOCK_MONOTONIC, &to);
  puts(to.tv_sec - from.tv_sec > 1 ? "slow" : "fast");
  curl_easy_cleanup(easy);
}
