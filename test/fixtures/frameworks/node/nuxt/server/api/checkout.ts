const { ORIGIN } = process.env;

export default defineEventHandler(async (event) => {
  const first = await $fetch(`${ORIGIN}/json?call=first`); // first
  const second = await $fetch(`${ORIGIN}/json?call=second`); // second
  setHeader(event, 'x-app', 'shop');
  return { first, second };
});
