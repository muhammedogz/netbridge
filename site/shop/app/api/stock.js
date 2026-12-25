export async function stock() {
  await fetch('http://localhost:8791/v1/stock').catch(() => {});
}
