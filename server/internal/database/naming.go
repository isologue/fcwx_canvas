package database

import (
	"strings"

	"gorm.io/gorm/schema"
)

// schemaNaming 保持表名与前端既有库一致：全小写下划线、不自动复数化。
type schemaNaming struct{}

func (schemaNaming) TableName(str string) string {
	return schema.NamingStrategy{}.TableName(str)
}

func (n schemaNaming) SchemaName(table string) string { return table }

func (n schemaNaming) ColumnName(table, column string) string {
	// 字段已在 model 中用 gorm:"column:..." 显式声明，这里兜底转为蛇形。
	return schema.NamingStrategy{}.ColumnName(table, column)
}

func (n schemaNaming) JoinTableName(joinTable string) string {
	return strings.ToLower(joinTable)
}

func (n schemaNaming) RelationshipFKName(rel schema.Relationship) string {
	return schema.NamingStrategy{}.RelationshipFKName(rel)
}

func (n schemaNaming) CheckerName(table, column string) string {
	return schema.NamingStrategy{}.CheckerName(table, column)
}

func (n schemaNaming) IndexName(table, column string) string {
	return schema.NamingStrategy{}.IndexName(table, column)
}

func (n schemaNaming) UniqueName(table, column string) string {
	return schema.NamingStrategy{}.UniqueName(table, column)
}
