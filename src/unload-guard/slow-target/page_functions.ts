export const revalidate = 0;
export const dynamic = true;

export async function getProps() {
  await new Promise((resolve) => setTimeout(resolve, 400));
  return {
    delayedAt: Date.now(),
  };
}
