export type Menu = { page: string; isOpen: boolean };

/** An open menu closes on the next page, and is still closed when she comes back. */
export const onPage = (menu: Menu, page: string): Menu =>
  menu.page === page ? menu : { page, isOpen: false };
