export const ppr = true;
export const revalidate = 3600;

export function getStaticPaths() {
  return ["chromium", "firefox", "webkit"];
}
