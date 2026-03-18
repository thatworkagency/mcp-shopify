#!/usr/bin/env node
/**
 * Shopify MCP Server
 *
 * Read-only MCP server for Shopify Admin API.
 * HTTP transport with multi-store support via request headers.
 *
 * Required headers (per request):
 *   x-shopify-store   — e.g. mystore.myshopify.com
 *   x-shopify-token   — Shopify Admin API access token (shpat_xxx)
 */

import http from "node:http";
import { randomUUID } from "node:crypto";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";

const PORT = parseInt(process.env.PORT ?? "3000", 10);
const HOST = process.env.HOST ?? "0.0.0.0";
const API_VERSION = process.env.SHOPIFY_API_VERSION ?? "2025-01";

// ─── Shopify GraphQL Client ───────────────────────────────────────────────────

interface GQLResponse<T> {
  data?: T;
  errors?: { message: string }[];
}

class ShopifyClient {
  constructor(
    private readonly store: string,
    private readonly token: string,
    private readonly apiVersion = API_VERSION
  ) {}

  async query<T>(
    document: string,
    variables?: Record<string, unknown>
  ): Promise<T> {
    const url = `https://${this.store}/admin/api/${this.apiVersion}/graphql.json`;

    const res = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Shopify-Access-Token": this.token,
      },
      body: JSON.stringify({ query: document, variables }),
    });

    if (!res.ok) {
      throw new Error(
        `Shopify API ${res.status}: ${await res.text()}`
      );
    }

    const json = (await res.json()) as GQLResponse<T>;

    if (json.errors?.length) {
      throw new Error(json.errors.map((e) => e.message).join("; "));
    }

    if (!json.data) {
      throw new Error("Empty response from Shopify API");
    }

    return json.data;
  }
}

// ─── Build MCP Server ─────────────────────────────────────────────────────────

function buildServer(shopify: ShopifyClient): McpServer {
  const server = new McpServer({
    name: "mcp-shopify",
    version: "0.1.0",
  });

  // ── get_shop_info ──────────────────────────────────────────────────────────
  server.tool(
    "get_shop_info",
    "Get information about the Shopify store (name, domain, currency, plan)",
    async () => {
      const data = await shopify.query<{ shop: unknown }>(`
        query {
          shop {
            id name email
            primaryDomain { url host }
            currencyCode timezone
            plan { displayName }
          }
        }
      `);
      return { content: [{ type: "text", text: JSON.stringify(data.shop, null, 2) }] };
    }
  );

  // ── get_products ───────────────────────────────────────────────────────────
  server.tool(
    "get_products",
    "Fetch products with optional filtering and pagination",
    {
      first: z.number().min(1).max(250).default(10).describe("Number of products (max 250)"),
      query: z.string().optional().describe("Search query (title, tags, vendor, etc.)"),
      after: z.string().optional().describe("Pagination cursor (endCursor from previous response)"),
    },
    async ({ first, query, after }) => {
      const data = await shopify.query<{
        products: { edges: { node: unknown; cursor: string }[]; pageInfo: { hasNextPage: boolean; endCursor: string } };
      }>(`
        query GetProducts($first: Int!, $query: String, $after: String) {
          products(first: $first, query: $query, after: $after) {
            edges {
              cursor
              node {
                id title handle status vendor productType tags createdAt updatedAt
                variants(first: 5) { edges { node { id title sku price inventoryQuantity availableForSale } } }
                images(first: 1) { edges { node { url altText } } }
              }
            }
            pageInfo { hasNextPage endCursor }
          }
        }
      `, { first, query, after });

      return {
        content: [{
          type: "text",
          text: JSON.stringify({
            products: data.products.edges.map((e) => e.node),
            pagination: data.products.pageInfo,
          }, null, 2),
        }],
      };
    }
  );

  // ── get_product ────────────────────────────────────────────────────────────
  server.tool(
    "get_product",
    "Fetch a single product by ID (gid://shopify/Product/xxx) or URL handle",
    {
      id: z.string().optional().describe("Product GID — gid://shopify/Product/xxx"),
      handle: z.string().optional().describe("Product URL handle"),
    },
    async ({ id, handle }) => {
      if (!id && !handle) throw new Error("Provide either 'id' or 'handle'");

      const fragment = `
        id title handle description descriptionHtml status vendor productType
        tags createdAt updatedAt publishedAt
        options { name values }
        variants(first: 100) {
          edges { node {
            id title sku price compareAtPrice inventoryQuantity availableForSale
            selectedOptions { name value }
          }}
        }
        images(first: 20) { edges { node { id url altText width height } } }
        metafields(first: 20) { edges { node { namespace key value type } } }
      `;

      let product: unknown;
      if (id) {
        const data = await shopify.query<{ product: unknown }>(`
          query($id: ID!) { product(id: $id) { ${fragment} } }
        `, { id });
        product = data.product;
      } else {
        const data = await shopify.query<{ productByHandle: unknown }>(`
          query($handle: String!) { productByHandle(handle: $handle) { ${fragment} } }
        `, { handle });
        product = data.productByHandle;
      }

      if (!product) {
        return { content: [{ type: "text", text: "Product not found" }], isError: true };
      }
      return { content: [{ type: "text", text: JSON.stringify(product, null, 2) }] };
    }
  );

  // ── search_products ────────────────────────────────────────────────────────
  server.tool(
    "search_products",
    "Search products by title, SKU, vendor, or tags",
    {
      query: z.string().describe("Search term (title, SKU, vendor, tags)"),
      first: z.number().min(1).max(250).default(20).describe("Number of results"),
    },
    async ({ query, first }) => {
      const data = await shopify.query<{
        products: { edges: { node: unknown }[] };
      }>(`
        query SearchProducts($first: Int!, $query: String!) {
          products(first: $first, query: $query) {
            edges {
              node {
                id title handle status vendor productType tags
                variants(first: 5) { edges { node { id title sku price inventoryQuantity } } }
              }
            }
          }
        }
      `, { first, query });

      return {
        content: [{ type: "text", text: JSON.stringify(data.products.edges.map((e) => e.node), null, 2) }],
      };
    }
  );

  // ── get_orders ─────────────────────────────────────────────────────────────
  server.tool(
    "get_orders",
    "Fetch orders with optional filtering and pagination (newest first)",
    {
      first: z.number().min(1).max(250).default(10).describe("Number of orders"),
      query: z.string().optional().describe("Filter (e.g. 'status:open', 'created_at:>2024-01-01')"),
      after: z.string().optional().describe("Pagination cursor"),
    },
    async ({ first, query, after }) => {
      const data = await shopify.query<{
        orders: { edges: { node: unknown; cursor: string }[]; pageInfo: { hasNextPage: boolean; endCursor: string } };
      }>(`
        query GetOrders($first: Int!, $query: String, $after: String) {
          orders(first: $first, query: $query, after: $after, sortKey: CREATED_AT, reverse: true) {
            edges {
              cursor
              node {
                id name orderNumber processedAt createdAt updatedAt cancelledAt
                closed closedAt displayFinancialStatus displayFulfillmentStatus
                totalPriceSet { shopMoney { amount currencyCode } }
                subtotalPriceSet { shopMoney { amount currencyCode } }
                totalShippingPriceSet { shopMoney { amount currencyCode } }
                totalTaxSet { shopMoney { amount currencyCode } }
                customer { id email firstName lastName }
                lineItems(first: 50) {
                  edges { node { id title quantity variant { id sku price } } }
                }
              }
            }
            pageInfo { hasNextPage endCursor }
          }
        }
      `, { first, query, after });

      return {
        content: [{
          type: "text",
          text: JSON.stringify({
            orders: data.orders.edges.map((e) => e.node),
            pagination: data.orders.pageInfo,
          }, null, 2),
        }],
      };
    }
  );

  // ── get_order ──────────────────────────────────────────────────────────────
  server.tool(
    "get_order",
    "Fetch a single order by ID (gid://shopify/Order/xxx)",
    {
      id: z.string().describe("Order GID — gid://shopify/Order/xxx"),
    },
    async ({ id }) => {
      const data = await shopify.query<{ order: unknown }>(`
        query GetOrder($id: ID!) {
          order(id: $id) {
            id name orderNumber processedAt createdAt updatedAt cancelledAt
            closed closedAt displayFinancialStatus displayFulfillmentStatus
            confirmed confirmationNumber customerLocale note email phone
            totalPriceSet { shopMoney { amount currencyCode } }
            subtotalPriceSet { shopMoney { amount currencyCode } }
            totalShippingPriceSet { shopMoney { amount currencyCode } }
            totalTaxSet { shopMoney { amount currencyCode } }
            totalDiscountsSet { shopMoney { amount currencyCode } }
            customer { id email firstName lastName phone }
            shippingAddress { address1 address2 city province country zip phone }
            billingAddress { address1 address2 city province country zip phone }
            lineItems(first: 100) {
              edges { node {
                id title quantity
                variant {
                  id title sku price
                  product { id title handle }
                }
                originalUnitPriceSet { shopMoney { amount } }
                discountedUnitPriceSet { shopMoney { amount } }
              }}
            }
            fulfillments {
              id status createdAt updatedAt
              trackingInfo { number url company }
            }
          }
        }
      `, { id });

      if (!data.order) {
        return { content: [{ type: "text", text: "Order not found" }], isError: true };
      }
      return { content: [{ type: "text", text: JSON.stringify(data.order, null, 2) }] };
    }
  );

  // ── get_customers ──────────────────────────────────────────────────────────
  server.tool(
    "get_customers",
    "Fetch customers with optional filtering and pagination",
    {
      first: z.number().min(1).max(250).default(10).describe("Number of customers"),
      query: z.string().optional().describe("Search (name, email, phone)"),
      after: z.string().optional().describe("Pagination cursor"),
    },
    async ({ first, query, after }) => {
      const data = await shopify.query<{
        customers: { edges: { node: unknown; cursor: string }[]; pageInfo: { hasNextPage: boolean; endCursor: string } };
      }>(`
        query GetCustomers($first: Int!, $query: String, $after: String) {
          customers(first: $first, query: $query, after: $after, sortKey: CREATED_AT, reverse: true) {
            edges {
              cursor
              node {
                id email firstName lastName phone createdAt updatedAt
                state verifiedEmail tags
                defaultAddress { address1 city province country zip }
                ordersCount { count }
                amountSpent { amount currencyCode }
              }
            }
            pageInfo { hasNextPage endCursor }
          }
        }
      `, { first, query, after });

      return {
        content: [{
          type: "text",
          text: JSON.stringify({
            customers: data.customers.edges.map((e) => e.node),
            pagination: data.customers.pageInfo,
          }, null, 2),
        }],
      };
    }
  );

  // ── get_customer ───────────────────────────────────────────────────────────
  server.tool(
    "get_customer",
    "Fetch a single customer by ID (gid://shopify/Customer/xxx)",
    {
      id: z.string().describe("Customer GID — gid://shopify/Customer/xxx"),
    },
    async ({ id }) => {
      const data = await shopify.query<{ customer: unknown }>(`
        query GetCustomer($id: ID!) {
          customer(id: $id) {
            id email firstName lastName phone createdAt updatedAt
            state verifiedEmail tags note
            defaultAddress { address1 address2 city province country zip phone }
            addresses(first: 10) { edges { node { address1 address2 city province country zip phone } } }
            orders(first: 20) {
              edges { node {
                id name processedAt displayFinancialStatus displayFulfillmentStatus
                totalPriceSet { shopMoney { amount currencyCode } }
              }}
            }
            ordersCount { count }
            amountSpent { amount currencyCode }
            averageOrderAmount { amount currencyCode }
          }
        }
      `, { id });

      if (!data.customer) {
        return { content: [{ type: "text", text: "Customer not found" }], isError: true };
      }
      return { content: [{ type: "text", text: JSON.stringify(data.customer, null, 2) }] };
    }
  );

  // ── get_inventory_levels ───────────────────────────────────────────────────
  server.tool(
    "get_inventory_levels",
    "Fetch inventory levels for a product variant across all locations",
    {
      variantId: z.string().describe("Variant GID — gid://shopify/ProductVariant/xxx"),
    },
    async ({ variantId }) => {
      const data = await shopify.query<{ productVariant: unknown }>(`
        query GetInventory($id: ID!) {
          productVariant(id: $id) {
            id title sku inventoryQuantity
            inventoryItem {
              id sku tracked
              inventoryLevels(first: 20) {
                edges { node {
                  id
                  quantities(names: ["available","incoming","committed","damaged","on_hand","quality_control","reserved","safety_stock"]) {
                    name quantity
                  }
                  location { id name isActive }
                }}
              }
            }
          }
        }
      `, { id: variantId });

      if (!data.productVariant) {
        return { content: [{ type: "text", text: "Variant not found" }], isError: true };
      }
      return { content: [{ type: "text", text: JSON.stringify(data.productVariant, null, 2) }] };
    }
  );

  return server;
}

// ─── HTTP Server ──────────────────────────────────────────────────────────────

const httpServer = http.createServer(async (req, res) => {
  // Health check
  if (req.method === "GET" && req.url === "/health") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ status: "ok", name: "mcp-shopify", version: "0.1.0" }));
    return;
  }

  // MCP endpoint — must be POST /mcp
  if (req.method !== "POST" || req.url !== "/mcp") {
    res.writeHead(404);
    res.end("Not found");
    return;
  }

  // Extract multi-store credentials from headers
  const store = req.headers["x-shopify-store"] as string | undefined;
  const token = req.headers["x-shopify-token"] as string | undefined;

  if (!store || !token) {
    res.writeHead(400, { "Content-Type": "application/json" });
    res.end(JSON.stringify({
      error: "Missing required headers: x-shopify-store and x-shopify-token",
    }));
    return;
  }

  try {
    const shopify = new ShopifyClient(store, token);

    // Stateless transport: new transport + server per request (no session state)
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined, // stateless
    });

    const mcpServer = buildServer(shopify);

    // Clean up after request
    res.on("close", () => {
      transport.close().catch(() => {});
    });

    await mcpServer.connect(transport);
    await transport.handleRequest(req, res);
  } catch (err) {
    console.error("Request error:", err);
    if (!res.headersSent) {
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Internal server error" }));
    }
  }
});

httpServer.listen(PORT, HOST, () => {
  console.log(`🛍️  Shopify MCP Server`);
  console.log(`   Listening: http://${HOST}:${PORT}/mcp`);
  console.log(`   Health:    http://${HOST}:${PORT}/health`);
  console.log(`   Auth:      x-shopify-store + x-shopify-token headers`);
  console.log(`   API:       Shopify Admin GraphQL ${API_VERSION}`);
  console.log();
  console.log("Ready. Waiting for connections...");
});

process.on("SIGINT", () => {
  console.log("\nShutting down...");
  httpServer.close(() => process.exit(0));
});

process.on("SIGTERM", () => {
  httpServer.close(() => process.exit(0));
});
