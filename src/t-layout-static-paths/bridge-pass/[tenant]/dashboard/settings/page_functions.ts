export const revalidate = false;
export const getStaticPaths = () => [{ tenant: "acme" }, { tenant: "globex" }];
