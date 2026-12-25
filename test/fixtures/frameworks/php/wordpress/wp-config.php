<?php
// The database is a file, by the plugin sqlite-database-integration, and nobody outside gets a call.
define('DB_NAME', 'shop');
define('DB_DIR', __DIR__ . '/wp-content/database/');
define('WP_HTTP_BLOCK_EXTERNAL', true);
define('WP_ACCESSIBLE_HOSTS', '127.0.0.1');
define('DISABLE_WP_CRON', true);
define('AUTOMATIC_UPDATER_DISABLED', true);
if (isset($_SERVER['HTTP_HOST'])) {
    define('WP_HOME', "http://$_SERVER[HTTP_HOST]");
    define('WP_SITEURL', "http://$_SERVER[HTTP_HOST]");
}
$table_prefix = 'wp_';
defined('ABSPATH') || define('ABSPATH', __DIR__ . '/');
require_once ABSPATH . 'wp-settings.php';
