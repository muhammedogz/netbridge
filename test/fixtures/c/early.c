/* A library that has a handle ready before anything else starts, and with PROGRAM one that uses it. */
#include <stdio.h>
#include <stdlib.h>

void *curl_easy_init(void);
int curl_easy_setopt(void *, int, ...);
int curl_easy_perform(void *);
int fetch(void);

#ifdef PROGRAM
int main(void) { return fetch(); }
#else
static void *easy;
static int heard;

static size_t take(char *data, size_t size, size_t count, void *of) {
  printf("[%.*s]\n", (int)(size * count), data);
  return size * count;
}

static int hear(void *handle, int kind, char *data, size_t size, void *of) {
  heard += kind == 2;
  return 0;
}

__attribute__((constructor)) static void at_start(void) {
  easy = curl_easy_init();
  curl_easy_setopt(easy, 20011, take);
  curl_easy_setopt(easy, 20094, hear);
  curl_easy_setopt(easy, 41, 1L);
  curl_easy_setopt(easy, 155, 20000L);
}

int fetch(void) {
  char url[256];
  snprintf(url, sizeof url, "%s/json?case=early", getenv("ORIGIN"));
  curl_easy_setopt(easy, 10002, url);
  for (int i = 0; i < 2; i++) {
    int result = curl_easy_perform(easy);
    printf("%d, heard %d\n", result, heard);
  }
  return 0;
}
#endif
