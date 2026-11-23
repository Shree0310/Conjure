import { Sandbox } from "@vercel/sandbox";
import "dotenv/config";

async function deleteSpecificSandboxes() {
  try {
    const token = process.env.VERCEL_TOKEN;
    const projectId = process.env.VERCEL_PROJECT_ID;

    if (!token || !projectId) {
      throw new Error("Missing Vercel credentials");
    }

    // List of sandboxes you see in your dashboard
    const sandboxNames = [
      "jade-total-ermine-TRa8gp",
      "plum-uniform-wildcat-eA1dNQ",
      "black-determined-giraffe-iAohsr",
      "teal-positive-lemur-BVKeUH",
      "yellow-federal-mackerel-ewFPEu",
      "azure-cruel-mastodon-xZtEmK",
      "crimson-active-landfowl-sFEMd7",
      "lavender-continuous-antlion-mVbwPF",
      "salmon-liable-snipe-QnHjmW",
      "cyan-soft-egret-AqMAhv",
      "yellow-calm-toad-vW5qL3",
    ];

    console.log(`\n=== Deleting ${sandboxNames.length} Sandboxes ===\n`);

    let successCount = 0;
    let failCount = 0;

    for (const name of sandboxNames) {
      try {
        // Use direct API call to delete sandbox
        const response = await fetch(
          `https://api.vercel.com/v2/sandboxes/${name}`,
          {
            method: "DELETE",
            headers: {
              Authorization: `Bearer ${token}`,
            },
          }
        );

        if (response.ok) {
          console.log(`✅ Deleted: ${name}`);
          successCount++;
        } else {
          const error = await response.json();
          console.error(`❌ Failed to delete ${name}:`, error.error?.message || "Unknown error");
          failCount++;
        }
      } catch (error: any) {
        console.error(`❌ Failed to delete ${name}:`, error.message);
        failCount++;
      }
    }

    console.log(`\n=== Summary ===`);
    console.log(`✅ Successfully deleted: ${successCount}`);
    console.log(`❌ Failed: ${failCount}`);
    console.log(`\n💡 After deletion, wait a few minutes and try creating a new sandbox.`);
  } catch (error) {
    console.error("\n❌ Error:", error);
    process.exit(1);
  }
}

deleteSpecificSandboxes();
