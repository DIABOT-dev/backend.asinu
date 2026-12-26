UPDATE health_feed_content_items
   SET action_label = 'Mở Kết nối gia đình',
       updated_at = NOW()
 WHERE id = 'family-why-parents-hide-symptoms'
   AND action_label = 'Mở Care Circle';
