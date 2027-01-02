import { z } from "zod";
import { defineTool } from "./tool.ts";

export const getMenu = defineTool({
  name: "get_menu",
  description: "Get the dishes available now, with their IDs, prices and allergens.",
  schema: z.object({
    category: z.enum(["main", "light", "dessert", "drink"]).optional().describe("Leave out for the whole menu"),
  }),

  async run({ category }, { db }) {
    let query = db
      .from("menu_items")
      .select("id, name, description, category, price_usd, allergens")
      .eq("is_available", true);
    if (category) query = query.eq("category", category);

    const { data } = await query.throwOnError();
    return data;
  },
});
