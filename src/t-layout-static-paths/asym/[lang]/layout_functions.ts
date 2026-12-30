export const getStaticPaths = () => ["en", "es"];

export function revalidate(params?: { lang?: string }) {
  return params?.lang === "es" ? 0 : false;
}
